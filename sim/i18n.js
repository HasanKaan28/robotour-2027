// sim/i18n.js - Lightweight TR/EN localization helper and dictionaries for sim3d.html and sim/*.js.
// Designed so internal model IDs, fixture keys, and #oztest assertions never change when EN is active.

const STORAGE_KEY = 'robotour-sim3d-lang';
let LANG = 'tr';
const LISTENERS = new Set();

export function normLang(v) {
  return String(v || '').toLowerCase().startsWith('en') ? 'en' : 'tr';
}

export function initLang(isTest) {
  let l = null;
  try {
    const q = new URLSearchParams(location.search);
    if (q.has('lang')) l = q.get('lang');
    if (!l && location.hash) {
      const h = new URLSearchParams(location.hash.slice(1));
      if (h.has('lang')) l = h.get('lang');
    }
    if (!l && !isTest) {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) l = saved;
    }
  } catch (e) { /* storage / URL unavailable */ }
  LANG = normLang(l || 'tr');
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = LANG;
  }
  return LANG;
}

export function getLang() { return LANG; }
export function isEn() { return LANG === 'en'; }
export function t(tr, en) { return LANG === 'en' ? en : tr; }

export function onLang(fn) {
  LISTENERS.add(fn);
  return () => LISTENERS.delete(fn);
}

export function setLang(lang, opt = {}) {
  const next = normLang(lang);
  const persist = opt.persist !== false;
  const updateUrl = opt.updateUrl !== false;
  const changed = next !== LANG;
  LANG = next;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = LANG;
  }
  if (persist) {
    try { localStorage.setItem(STORAGE_KEY, LANG); } catch (e) { /* ignore */ }
  }
  if (updateUrl && typeof history !== 'undefined' && history.replaceState) {
    try {
      const u = new URL(location.href);
      u.searchParams.set('lang', LANG);
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch (e) { /* ignore */ }
  }
  if (changed || opt.force) {
    for (const fn of [...LISTENERS]) {
      try { fn(LANG); } catch (e) { console.error('[i18n]', e); }
    }
  }
  return LANG;
}

export function fmt(v, d = 0) {
  if (v == null || !isFinite(v)) return '-';
  const k = Math.pow(10, d);
  const s = (Math.round(v * k) / k).toFixed(d);
  const clean = s === '-0' || s === '-0.' + '0'.repeat(d) ? (d ? '0.' + '0'.repeat(d) : '0') : s;
  return LANG === 'en' ? clean : clean.replace('.', ',');
}

export function fmtN(v) {
  if (v == null || !isFinite(v)) return '-';
  const s = String(Math.round(v * 100) / 100);
  return LANG === 'en' ? s : s.replace('.', ',');
}

export function fmtKM(v) {
  if (v == null || !isFinite(v)) return '-';
  const s = (Math.round(v * 100) / 100).toFixed(2);
  const [i, d] = s.split('.');
  if (LANG === 'en') {
    return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + d;
  }
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d;
}

/* ==================== Core sim3d dictionaries ==================== */

export const GROUPS_EN = {
  comp: 'Compute & electronics',
  sens: 'Sensors',
  pow: 'Power',
  safe: 'Safety',
  load: 'Payload',
  gen: 'Other'
};

export const LEVEL_EN = {
  datasheet: 'Datasheet',
  distributor: 'Distributor data',
  estimate: 'Estimate'
};

export const SURF_NAME_EN = {
  deck: 'Deck',
  floor: 'Box floor',
  wallF: 'Front wall',
  wallB: 'Rear wall',
  wallL: 'Left wall',
  wallR: 'Right wall',
  hb: 'Hoverboard body',
  tail: 'Caster arm'
};

export const PART_NAME_EN = {
  jet: 'Jetson Orin Nano Super',
  ssd: 'Kingston NV3 SSD',
  nano: 'Arduino Nano V3',
  hub: 'USB hub (7-port)',
  cp2102: 'USB-UART CP2102',
  relay: 'Relay module OKY3011',
  hbmb: 'Hoverboard mainboard',
  lidar: 'RPLidar C1',
  cam: 'Logitech C922 camera',
  gnss: 'Radiolink M8N GNSS',
  gplate: 'GNSS ground plane',
  imu: 'BNO085 IMU',
  us: 'JSN-SR04T sonar',
  us_board: 'JSN-SR04T driver board',
  bat: '36 V battery pack',
  spare: 'Spare 36 V pack',
  pololu: 'Pololu D36V50F12 12 V',
  pololu24: 'Pololu D42V55F24 24 V',
  lm24: 'LM2596HVS 24 V',
  lm12: 'LM2596HVS 12 V',
  cont: 'Contactor 24 V, 12 A',
  mcb: 'DC MCB breaker',
  xt60: 'XT60H connector pair',
  estop: 'E-stop (40 mm)',
  estopbox: 'E-stop enclosure (XALK01)',
  btn: 'Green loading button',
  siren: 'Siren 12 V 105 dB',
  lamp: 'Signal lamp 12 V',
  barrel: '5 L keg (full)',
  cradle: 'Keg cradle',
  can: '500 ml can (full)',
  mast: 'Mast (aluminium)',
  cable: 'Cables & small parts',
  box: 'Generic enclosure'
};

export const PART_HINT_EN = {
  ssd: 'Actually plugs into the M.2 slot underneath the Jetson board',
  hbmb: 'Normally inside the hoverboard shell, its mass is already included in the hoverboard mass; placing it separately double-counts it',
  us_board: 'Not waterproof; must sit inside the dry box',
  bat: 'The hoverboard mass (13.5 kg) includes this pack; because it is placed separately here, base mass defaults to 12.5 kg',
  spare: 'For swapping between rounds; do not mount if not carried on the robot',
  pololu24: 'Alternative option, not in BOM',
  estopbox: 'Enclosure not in BOM; surface-mount option instead of panel flush-mounting on the deck',
  cradle: 'Team-designed (HDPE plate recessed for the keg); dimensions are editable',
  cable: 'Wires, ferrules, ties, terminals; XT60 and CP2102 are separate parts'
};

export const DEFAULT_LABEL_EN = {
  'Lidar direği': 'Lidar mast',
  'Kamera (C922)': 'Camera (C922)',
  'GNSS direği': 'GNSS mast',
  'Sonar sol': 'Sonar left',
  'Sonar orta': 'Sonar centre',
  'Sonar sağ': 'Sonar right',
  'Lamba direği': 'Lamp mast',
  'XT60 (batarya)': 'XT60 (battery)',
  'XT60 (dağıtım)': 'XT60 (distribution)',
  'Sonar kartı sol': 'Sonar board left',
  'Sonar kartı orta': 'Sonar board centre',
  'Sonar kartı sağ': 'Sonar board right',
  'Kingston NV3 SSD (Jetson altında)': 'Kingston NV3 SSD (under Jetson)',
  'BNO085 (1)': 'BNO085 (1)',
  'BNO085 (2, yedek)': 'BNO085 (2, spare)',
  'CP2102 (hoverboard)': 'CP2102 (hoverboard)',
  'CP2102 (GNSS)': 'CP2102 (GNSS)',
  'Röle (siren)': 'Relay (siren)',
  'Röle (lamba)': 'Relay (lamp)',
  'Genel kutu': 'Generic box'
};

export function partLabel(p, CBY) {
  if (!p) return '';
  if (LANG !== 'en') return p.label;
  if (DEFAULT_LABEL_EN[p.label]) return DEFAULT_LABEL_EN[p.label];
  const c = CBY && CBY[p.k];
  if (c && p.label === c.name && PART_NAME_EN[p.k]) return PART_NAME_EN[p.k];
  return p.label;
}

export const BASEF_EN = {
  wheelD: 'Wheel diameter',
  wheelW: 'Wheel width',
  track: 'Track width',
  bodyL: 'Body length',
  bodyH: 'Body height',
  deckF: 'Deck front overhang',
  cw: 'Box width',
  cl: 'Box length',
  ch: 'Box height',
  clear: 'Ground clearance',
  deckH: 'Deck top height',
  tl: 'Tail arm length',
  tw: 'Tail arm width',
  casterD: 'Caster Ø',
  casterW: 'Caster width',
  casterOff: 'Caster swivel offset',
  mHb: 'Hoverboard (kg)',
  mBox: 'Box+deck (kg)',
  mTail: 'Arm+caster (kg)'
};

const ENTITY_EN = {
  'sol teker': 'left wheel',
  'sağ teker': 'right wheel',
  'caster': 'caster',
  'rampa': 'ramp',
  'bordür': 'curb',
  'yaya': 'pedestrian',
  'koşucu': 'runner',
  'bisikletli': 'cyclist',
  'kaykay / scooter': 'skateboard / scooter',
  'köpek': 'dog',
  'bebek arabası': 'stroller',
  'robot': 'robot',
  'hakem': 'referee',
  'takım refakatçisi': 'team escort',
  'figüran (yapay engel)': 'figurant (artificial obstacle)',
  'muz kutusu (yapay engel)': 'banana box (artificial obstacle)',
  'yol kapalı (bariyer)': 'road closed (barrier)',
  'bank': 'bench',
  'ağaç': 'tree',
  'çöp kutusu': 'trash bin',
  'aydınlatma direği': 'lamp post',
  'beton blok': 'concrete block',
  'bariyer direği': 'bollard',
  'bayrak direği': 'flagpole',
  'direk': 'pole',
  'bilgi tabelası': 'info sign',
  'çeşme havuzu': 'fountain basin',
  'su musluğu': 'water tap',
  'anıt': 'monument',
  'kapı direği': 'gatepost',
  'büfe': 'kiosk',
  'tuvalet': 'restroom',
  'bisiklet parkı': 'bike rack',
  'restoran': 'restaurant',
  'restoran masası': 'restaurant table',
  'servis çadırı': 'service tent',
  'masa': 'table',
  'QR panosu': 'QR stand',
  'boşaltma işareti': 'unloading flag',
  'çit (bitki)': 'hedge',
  'tel çit': 'wire fence',
  'duvar': 'wall',
  'bina': 'building'
};

export function entityName(raw) {
  if (!raw) return '';
  if (LANG !== 'en') return String(raw);
  const s = String(raw);
  if (ENTITY_EN[s]) return ENTITY_EN[s];
  if (s.startsWith('robot: ')) return 'robot: ' + s.slice(7);
  if (s.startsWith('bina: ')) return 'building: ' + s.slice(6);
  return s;
}

export const MODES_EN = {
  tasarim: { text: 'Design', title: 'Part layout & statics (Shift+1)' },
  sur: { text: 'Drive', title: 'Manual driving (Shift+2)' },
  otonom: { text: 'Autonomous test', title: 'Autonomous round under Robotour 2026 rules (Shift+3)' },
  ek: { text: 'Extra tests', title: 'Scenarios & batch runs (Shift+4)' },
  katalog: { text: 'Catalog', title: 'Parts & sensors catalog (Shift+5)' },
  kablolar: { text: 'Cables', title: 'Wiring harness (Shift+6)' },
  elektrik: { text: 'Electrical', title: 'Battery & power model (Shift+7)' }
};

export const VIEWS_EN = {
  ust: 'Top',
  yan: 'Side',
  on: 'Front',
  persp: 'Perspective'
};

export const TABS_EN = {
  pal: 'Parts',
  sel: 'Selected',
  sim: 'Result',
  base: 'Base',
  oto: 'Autonomy'
};

export const KEYS_POP_EN = [
  ['Left click / tap', 'Select a part; drop onto a surface when picked from palette'],
  ['Drag (part)', 'Move part across the mounting surface'],
  ['Drag (empty)', 'Orbit camera; right-click or two-finger drag pans'],
  ['Wheel / pinch', 'Zoom in/out'],
  ['Delete', 'Delete selected part'],
  ['Ctrl+Z / Ctrl+Y', 'Undo / redo'],
  ['Ctrl+D', 'Duplicate selected part'],
  ['T / E / Q', 'Free move / rotate / close gizmo'],
  ['Esc', 'Cancel placement, clear selection'],
  ['1 2 3 4, F', 'Top, side, front, perspective, fit view'],
  ['W A S D, arrows', 'Forward, reverse, turn in Drive mode'],
  ['Space', 'Hard brake in Drive mode (at traction limit)'],
  ['Shift+1 … Shift+7', 'Modes: Design, Drive, Autonomous test, Extra tests, Catalog, Cables, Electrical'],
  ['On mobile', 'Mode buttons above the stage; panels in tabs below']
];

export const KEYS_POP_TR = [
  ['Sol tık / dokun', 'Parça seç; paletten seçiliyken yüzeye bırak'],
  ['Sürükle (parça)', 'Parçayı yüzey üzerinde taşı'],
  ['Sürükle (boşluk)', 'Kamerayı döndür; sağ tık ya da iki parmak kaydırır'],
  ['Tekerlek / iki parmak', 'Yakınlaştır'],
  ['Delete', 'Seçili parçayı sil'],
  ['Ctrl+Z / Ctrl+Y', 'Geri al / yinele'],
  ['Ctrl+D', 'Seçili parçayı çoğalt'],
  ['T / E / Q', 'Serbest taşı / döndür / kapat'],
  ['Esc', 'Bırakmayı iptal et, seçimi kaldır'],
  ['1 2 3 4, F', 'Üst, yan, ön, perspektif, sığdır'],
  ['W A S D, oklar', 'Sür modunda ileri, geri, dönüş'],
  ['Boşluk', 'Sür modunda sert fren (tutunma sınırında)'],
  ['Shift+1 … Shift+7', 'Mod: Tasarım, Sür, Otonom test, Ek testler, Katalog, Kablolar, Elektrik'],
  ['Telefonda', 'Mod düğmeleri sahnenin üstünde; paneller sahnenin altındaki sekmelerde']
];

export const PD_EXTRA_DETAILS_EN = {
  hbWheel: 'Feeds DEF_BASE wheelD and wheelW. 10 x 2.125 pneumatic tyre (ETRTO 54-152), ~250 mm OD, ~55 mm width, ~4.0 kg estimate per wheel.',
  hbBody: 'Feeds DEF_BASE track (600 mm), bodyL (190 mm), bodyH (100 mm), mHb (12.5 kg minus separate battery pack). Overall 660 x 270 x 270 mm, 13.5 kg total manual envelope.',
  caster: '200 x 50 mm swivel caster (olx.ba 25 KM; dimension proxy Blickle LE-VE 200R: H = 235 mm, swivel offset F = 54 mm, plate 140 x 110 mm, 3.1 kg).'
};

/* ==================== Course module ==================== */

export const COURSE_SURF_EN = {
  sett: 'cobblestone (sett)',
  asphalt: 'asphalt',
  paving_stones: 'paving stones',
  compacted: 'compacted gravel (mlat)',
  fine_gravel: 'fine gravel',
  gravel: 'gravel',
  dirt: 'dirt',
  ground: 'forest floor',
  grass: 'grass',
  concrete: 'concrete',
  paved: 'paved',
  metal: 'metal',
  wood: 'wood',
  water: 'water',
  steps: 'steps'
};

export const COURSE_KIND_EN = {
  footway: 'footway',
  path: 'path',
  pedestrian: 'pedestrian area',
  bridleway: 'bridleway',
  service: 'service road',
  residential: 'residential road',
  steps: 'steps',
  tram: 'tram track',
  rail: 'railway'
};

export const COURSE_CANOPY_EN = {
  open: 'open sky',
  stromovka: 'park (sparse trees)',
  avenue: 'tree-lined avenue',
  dense: 'dense forest'
};

export const COURSE_TRAFFIC_EN = {
  main_avenue: 'main avenue',
  side_path: 'side path',
  near_restaurant_or_planetarium: 'near restaurant / planetarium'
};

export const COURSE_CAMERAS_EN = {
  harita: 'Map',
  takip: 'Follow',
  hakem: 'Referee',
  serbest: 'Free'
};

export function roundLabel(id, trLabel) {
  if (LANG !== 'en') return trLabel;
  if (String(id) === '0') return 'Pre-round';
  return 'Round ' + id;
}

/* ==================== Harness & Catalog module ==================== */

export const CABLE_CLASS_EN = {
  p36: '+36 V power (post-MCB / pack)',
  mot: '+36 V motor (post-contactor)',
  p12: '12 V (Jetson, siren, lamp)',
  ctl: '24 V e-stop loop',
  phase: 'Motor phase + Hall harness',
  usb: 'USB',
  sig: 'Signal (UART, I²C, GPIO)',
  sonar: 'Sonar transducer (40 kHz)'
};

export const RATING_NAME_EN = {
  mcb: 'MCB C20',
  cont: 'Contactor (AC-3 12 A; DC rating unverified)',
  idc: 'EFeru I_DC_MAX (per motor)',
  phase: 'EFeru I_MOT_MAX (phase, per wheel)',
  fuse_jet: 'Fuse 5 A (Jetson rail)',
  pololu: 'Pololu 12 V output',
  fuse_lm24: 'Fuse 1 A (coil rail)',
  fuse_lm12: 'Fuse 2 A (siren/lamp)',
  usb: 'Jetson USB port, hub (est. 0.9 A)'
};

export const PACK_NAME_EN = {
  bat: 'Primary pack (included with hoverboard)',
  spare: 'Spare pack (BOM #3)'
};

export const POWER_FLAG_EN = {
  usb_budget: 'USB: lidar and camera on dedicated Jetson ports (peak 0.8 A and 0.5 A); hub port typ ~0.22 A, peak ~0.46 A — all below 0.9 A port limit (estimate). Jetson total 5 V USB budget unverified.',
  cont: 'Contactor: 36-42 V DC breaking capacity is unverified. EFeru I_DC_MAX is per motor (bldc.c): combined peak 2 x 17 = 34 A (24 A at 12 A config), both above AC-3 12 A. Lowering I_DC_MAX alone does not protect the contactor. Use a DC-rated contactor + electrician sign-off. Board capacitors draw inrush on close (contact weld risk; pre-charge resistor optional).',
  firmware_cutoff: 'EFeru BAT_DEAD 3.37 V/cell = 33.7 V (at rest) shuts the board down: usable energy ~95% of pack; warning beeps at 36.0 V (LVL2) and 35.0 V (LVL1). Plan pack swaps by round energy.',
  bms: 'Pack BMS over-current and under-voltage trip thresholds are unknown; tripping also powers off the Jetson (Istrobotics 2026 R4: Jetson shut down on low UPS voltage). Measure under load.',
  lidar_usb_drop: 'Lidar startup current 0.8 A: a long/thin USB cable can drop below 4.8 V (voltage_drop).',
  lm24_dropout: 'LM2596 needs ~26 V input for 24 V output; at both motors on firmware limit (24-34 A total) pack can sag to 19-29 V (estimate). Hold-in voltage is lower than pull-in so the contactor does not drop at once (estimate), but test below 26 V.',
  pack_swap: 'Pack swap over single XT60 reboots the Jetson (~1 min). Only in the service area between rounds.',
  upstream_of_mcb: 'Pack lead and XT60 (battery) to MCB segment are protected only by BMS: keep short, anchored, and heat-shrunk.',
  hub_unknown: 'Exact Gembird hub variant (ACM) unconfirmed: verify external power port and per-port current on delivery.',
  lamp_unknown: 'Signal lamp current unknown (placeholder 0.5-1 A).'
};

export const DAY_PLAN_EN = 'Primary pack in the morning; hold E-stop pressed between rounds (~4.7 W coil savings). Swap to spare in the service area as shown in sim_on_real_profile.swaps. Staying powered for ~7 hours approaches both packs combined: plan lunchtime recharge (if mains available) or shut down Jetson during waits.';

export const CAP_WHY_EN = {
  'EFeru LVL2 (36,0 V) altı: takım politikası, tahmin': 'Below EFeru LVL2 (36.0 V): team policy, estimate',
  'EFeru LVL1 (35,0 V) altı: takım politikası, tahmin': 'Below EFeru LVL1 (35.0 V): team policy, estimate',
  'Jetson açılıyor: komut yok, kart seri zaman aşımında durur': 'Jetson booting: no commands, board stops on serial timeout',
  'Jetson kapalı: komut yok': 'Jetson off: no commands',
  'Hoverboard kartı kapalı (güç düğmesiyle açılmalı)': 'Hoverboard board off (press board power button)',
  'Paket değişiyor': 'Swapping battery pack',
  'BMS kesti: robotta güç yok': 'BMS cut off: no power on robot'
};

export function capWhyText(why) {
  if (!why || LANG !== 'en') return why;
  if (CAP_WHY_EN[why]) return CAP_WHY_EN[why];
  const m = /^Gerilim çökmesi sınırı \(BMS kesimi ≈ ([0-9.,]+) V \+ pay, tahmin\)$/.exec(why);
  if (m) return 'Voltage sag limit (BMS cutoff ≈ ' + m[1].replace(',', '.') + ' V + margin, estimate)';
  return why;
}

export const CABLE_FN_EN = {
  P01: 'Pack discharge lead -> XT60 (battery)',
  P02: 'XT60 (battery) -> MCB input 1(+) / 3(-)',
  P03: 'MCB output 2(+) / 4(-) -> terminal busbars',
  P04: 'Busbar + -> contactor 1 (3 poles in series: 2->3, 4->5 jumpers)',
  P05: 'Contactor 6 (switched +) and busbar - -> XT60 (distribution)',
  P06: 'XT60 (distribution) -> hoverboard mainboard battery input',
  P07: 'Busbar -> 5 A fuse -> Pololu 12 V converter input',
  P08: 'Pololu 12 V output -> Jetson DC barrel jack',
  P09: 'Busbar -> 1 A fuse -> LM2596HVS 24 V input',
  P10: 'E-stop loop: 24 V + -> mushroom NC (1-2) -> coil A1; A2 -> 24 V -',
  P11: 'Busbar -> 2 A fuse -> LM2596HVS 12 V input',
  P12: '12 V -> relay COM; relay NO -> siren / lamp; return -> 12 V -',
  P13: 'Siren extension: relay -> deck gland -> siren',
  P14: 'Lamp: relay -> under deck -> inside mast -> lamp',
  M01: 'Left motor: phase + Hall (stock)',
  M02: 'Right motor: phase + Hall (stock, through pivot tube)',
  M03: 'Power button (stock)',
  U01: 'USB hub uplink -> Jetson USB-A (usb1)',
  U02: 'CP2102 (hoverboard) -> hub port 3 (0.3 m USB-A ext.)',
  S01: 'CP2102 (hoverboard) <-> hoverboard USART2 (TX<->RX crossed, GND)',
  U03: 'CP2102 (GNSS) -> hub port 4 (0.3 m USB-A ext.)',
  S02: 'CP2102 (GNSS) <-> M8N (5 V, GND, TX<->RX) — inside mast',
  S03: 'RPLidar C1 -> USB adapter (under deck)',
  U04: 'Lidar USB adapter -> Jetson USB-A (usb2, direct; bypasses hub)',
  U05: 'C922 camera -> Jetson USB-A (usb3, direct; bypasses hub)',
  U06: 'Arduino Nano -> hub port 5 (mini-USB cable 0.3 m)',
  S04: 'Nano <-> BNO085 (1) I²C (STEMMA QT -> Dupont)',
  S05: 'Nano <-> sonar board left (5V, TRIG D2, ECHO D3, GND)',
  S06: 'Nano <-> sonar board centre (5V, TRIG D4, ECHO D5, GND)',
  S07: 'Nano <-> sonar board right (5V, TRIG D6, ECHO D7, GND)',
  S08: 'Sonar head left -> board (stock 2.5 m)',
  S09: 'Sonar head centre -> board (stock 2.5 m)',
  S10: 'Sonar head right -> board (stock 2.5 m)',
  S11: 'Green loading button (NO 3-4) -> Nano D8 / GND',
  S12: 'Nano D9 -> relay_siren trigger (VCC 5 V, GND, IN)',
  S13: 'Nano D10 -> relay_lamp trigger (VCC 5 V, GND, IN)',
  S14: 'Contactor aux contact 13-14 (NO) -> Nano D11 / GND (E-stop sense)'
};

export const CABLE_BASIS_EN = {
  'AWG + kılıf tahmin': 'AWG + jacket est.',
  'üretici verisi + tahmin': 'datasheet + est.',
  'tahmin': 'estimate'
};

export const COLOUR_EN = {
  kırmızı: 'red',
  siyah: 'black',
  sarı: 'yellow',
  yeşil: 'green',
  mavi: 'blue',
  'koyu mavi': 'dark blue',
  'koyu mavi-beyaz': 'dark blue-white',
  gri: 'grey',
  mor: 'purple',
  turuncu: 'orange',
  beyaz: 'white',
  stok: 'stock',
  'sarı/yeşil/mavi': 'yellow/green/blue',
  'kırmızı/siyah/sarı/yeşil/mavi': 'red/black/yellow/green/blue',
  'siyah (stok)': 'black (stock)',
  'kırmızı (kablonun kendi rengi)': 'red (stock cable)',
  'kırmızı + sarı makaron "MOT+"': 'red + yellow shrink "MOT+"'
};

export function cableProtText(pr) {
  if (!pr) return '-';
  const raw = pr.type || pr.device || '-';
  if (LANG !== 'en') return raw;
  const map = {
    'DC MCB 2P C20': 'DC MCB 2P C20',
    'kart içi': 'on-board',
    'LM2596 iç akım sınırı (tahmin)': 'LM2596 internal current limit (est.)',
    'Pololu çıkış akım sınırı (tahmin ~6 A)': 'Pololu output current limit (est. ~6 A)',
    'Paket BMS aşırı akım koruması (değeri bilinmiyor)': 'Pack BMS overcurrent limit (unknown)',
    'EFeru I_MOT_MAX 15 A (faz akımı tepe sınırı, sigorta değil)': 'EFeru I_MOT_MAX 15 A (phase peak limit, not a fuse)',
    'Jetson USB portu akım sınırı (0,9 A, tahmin)': 'Jetson USB port limit (0.9 A, est.)',
    'USB port akım sınırı (0,5 A, tahmin)': 'USB port limit (0.5 A, est.)',
    'USB port akım sınırı (0,9 A, tahmin)': 'USB port limit (0.9 A, est.)',
    'DC taşımaz (40 kHz sürüş sinyali)': 'No DC (40 kHz drive signal)',
    'Bıçak sigorta 1 A, ≥58 V DC anmalı (ATC/ATO 32 V değil; doğrulanacak)': 'Blade fuse 1 A, ≥58 V DC rated (not 32 V ATC/ATO; verify)',
    'Bıçak sigorta 2 A, ≥58 V DC anmalı (ATC/ATO 32 V değil; doğrulanacak)': 'Blade fuse 2 A, ≥58 V DC rated (not 32 V ATC/ATO; verify)',
    'Bıçak sigorta 5 A, ≥58 V DC anmalı (ATC/ATO 32 V değil; doğrulanacak)': 'Blade fuse 5 A, ≥58 V DC rated (not 32 V ATC/ATO; verify)'
  };
  return map[raw] || raw;
}

export function connectorName(cid, W) {
  const c = W && W.connectors && W.connectors.find((x) => x.id === cid);
  if (!c) return cid;
  if (LANG !== 'en') return c.name_tr + ' (' + cid.split('.')[0] + ')';
  const s = c.name_tr
    .replace('DC giriş jakı', 'DC input jack')
    .replace('alt, sol yığın', 'bottom, left stack')
    .replace('üst, sol yığın', 'top, left stack')
    .replace('alt, sağ yığın', 'bottom, right stack')
    .replace('üst, sağ yığın', 'top, right stack')
    .replace('40 pin başlık', '40-pin header')
    .replace('mavi', 'blue')
    .replace('Sabit üst bağlantı kablosu çıkışı', 'Captive uplink cable exit')
    .replace('USB-A erkek fiş', 'USB-A male plug')
    .replace('Başlık ', 'Header ')
    .replace('Vidalı klemens ', 'Screw terminal ')
    .replace('XH2.54-5P soket (arka)', 'XH2.54-5P socket (rear)')
    .replace('USB kablo çıkışı (arka)', 'USB cable exit (rear)')
    .replace('Kablo lastiği (arka)', 'Cable grommet (rear)')
    .replace('Transdüser kablo çıkışı (arka)', 'Transducer cable exit (rear)')
    .replace('Transdüser soketi (-X)', 'Transducer socket (-X)')
    .replace('Deşarj ucu (kırmızı/siyah; stok 2 pin fiş XT60 dişi ile değiştirilir)', 'Discharge lead (red/black; replace stock 2-pin plug with XT60 female)')
    .replace('Şarj ucu (3 pin, ince)', 'Charge lead (3-pin, thin)')
    .replace('Uç A (+Y)', 'End A (+Y)').replace('Uç B (-Y)', 'End B (-Y)')
    .replace('Delik ', 'Pin ')
    .replace('Lehim pedi ', 'Solder pad ')
    .replace('Klemens ucu', 'Terminal end')
    .replace('Klemens ', 'Terminal ')
    .replace('(giriş, +)', '(in, +)').replace('(çıkış, +)', '(out, +)')
    .replace('(giriş, -)', '(in, -)').replace('(çıkış, -)', '(out, -)')
    .replace('NC kontak ucu ', 'NC contact ')
    .replace('NO kontak ucu ', 'NO contact ')
    .replace('Kablo uçları (arka, 220 mm)', 'Wire leads (rear, 220 mm)')
    .replace('Kablo çıkışı (taban ortası, direğin içine)', 'Wire exit (base centre, into mast)')
    .replace('Direk üst ucu (boru içi Ø17)', 'Mast top (inside tube Ø17)')
    .replace('Direk alt ucu (güverte deliği)', 'Mast bottom (deck hole)')
    .replace('Akü girişi + (kırmızı kablo)', 'Battery input + (red wire)')
    .replace('Akü girişi - (siyah kablo)', 'Battery input - (black wire)')
    .replace('Sol yan kart konnektörü USART2 (EFeru VARIANT_USART)', 'Left sideboard UART USART2 (EFeru VARIANT_USART)')
    .replace('Sağ yan kart konnektörü USART3', 'Right sideboard UART USART3')
    .replace('Sol motor Hall konnektörü', 'Left motor Hall connector')
    .replace('Sağ motor Hall konnektörü', 'Right motor Hall connector')
    .replace('Sol motor faz kabloları (sarı/yeşil/mavi)', 'Left motor phase wires (yellow/green/blue)')
    .replace('Sağ motor faz kabloları (sarı/yeşil/mavi)', 'Right motor phase wires (yellow/green/blue)')
    .replace('Güç düğmesi konnektörü', 'Power button connector')
    .replace('SWD programlama pedleri', 'SWD programming pads')
    .replace('Hoverboard güç düğmesi (gövde ön yüzü, sağ yarı)', 'Hoverboard power button (front shell, right half)')
    .replace('Stok şarj soketi (kullanılmaz: paket kutuya taşındı)', 'Stock charge port (unused: pack moved into enclosure)')
    .replace('Sol motor kablo çıkışı (içi boş aks ucu, iç taraf)', 'Left motor cable exit (hollow axle inner end)')
    .replace('Sağ motor kablo çıkışı (içi boş aks ucu, iç taraf)', 'Right motor cable exit (hollow axle inner end)')
    .replace('Sigorta girişi (bara tarafı, -Y)', 'Fuse input (busbar side, -Y)')
    .replace('Sigorta çıkışı (yük tarafı, +Y)', 'Fuse output (load side, +Y)')
    .replace('Rakor ekseni (kablo geçişi)', 'Gland axis (cable feedthrough)')
    .replace('XH2.54-5P (lidar kablosu)', 'XH2.54-5P (lidar cable)')
    .replace('USB çıkışı', 'USB output');
  return s + ' (' + cid.split('.')[0] + ')';
}

/* ==================== Catalog Panel Dictionaries ==================== */

export const CAT_CATEGORY_EN = {
  'Bilgisayar': 'Compute',
  'Sensör': 'Sensors',
  'Güç': 'Power',
  'Sürüş': 'Drive',
  'Güvenlik': 'Safety',
  'Yük': 'Payload',
  'Kablo ve bağlantı': 'Wiring & hardware',
  'Alet ve yedek': 'Tools & spares'
};

export const CAT_GROUP_EN = {
  bih: 'Local purchase (Bosnia & Herzegovina)',
  robotshop: 'Import, order 1: RobotShop EU',
  digikey: 'Import, order 2: DigiKey (IMU)',
  arrow: 'Import, order 3: Arrow (Jetson)',
  rtk: 'RTK Stage 2 (excluded from totals)',
  nolink: 'No vendor link yet (est. ≈ 250 KM, excluded from totals)',
  oneri: 'Wiring harness recommendations (out of BOM, unpriced)',
  organizer: 'Payload provided by organizer'
};

export const CAT_SPEC_EN = {
  interface: 'Interface',
  voltage: 'Voltage',
  current_a: 'Current',
  power_w: 'Power',
  rate: 'Rate',
  range: 'Range',
  fov: 'Field of view',
  ip: 'Protection',
  rating: 'Rating',
  efficiency: 'Efficiency',
  note: 'Note'
};

export const CAT_OTHER_EN = {
  contacts: 'Contacts',
  size: 'Size',
  section: 'Cross-section',
  connector: 'Connector',
  firmware: 'Firmware',
  mass_kg: 'Mass (kg)',
  mass_note: 'Mass note',
  capacity_ah: 'Capacity (Ah)',
  config: 'Config',
  output: 'Output',
  capacity: 'Capacity',
  io: 'I/O',
  polarity: 'Polarity',
  coil: 'Coil',
  spl: 'SPL',
  power: 'Power',
  load: 'Load',
  content: 'Contents',
  compute: 'Compute'
};

export const CAT_CUR_EN = {
  idle: 'idle',
  typ: 'typ',
  peak: 'peak',
  start: 'startup',
  coil: 'coil'
};

export const CAT_ITEM_EN = {
  hoverboard: ['Hoverboard (2 motors, mainboard, battery, charger)', 'Flash EFeru FOC (VARIANT_USART); record compiled I_DC_MAX & I_MOT_MAX (I_DC_MAX is per motor: combined peak 2 × I_DC_MAX drives contactor choice). Test UART speed cmd and batVoltage telemetry off ground; insulate red 15 V lead. Verify pack label & capacity (4.4 Ah is a proxy).', 'Ask seller for mainboard photo first: must be single-board STM32F103RCT6 or GD32F103RCT6 (AT32 incompatible with EFeru). Wheel size unstated in ad; 8.5" preferred, 6.5" OK for v1.'],
  hoverboard2: ['Second hoverboard (same listing, black, backup unit)', 'Pre-flash spare mainboard with EFeru FOC and bench-test before race day.', 'Same model: spare mainboard and motors (MOSFET failure is most common); enables upgrade to 4WD (option b) if needed.'],
  spare_pack: ['Spare 36 V battery pack (5.2 Ah, new)', 'Charge to 42 V on race morning with XT60H female fitted; record resting voltage on label. Swap reboots Jetson: service area only.', 'For swapping between rounds.'],
  charger: ['42 V 2 A charger', 'Adapt plug to the pack 3-pin charge connector. Mains in service area unconfirmed: ask organizer, else arrive with two full packs.', 'For second pack. Verify plug type.'],
  ssd: ['NVMe SSD: Kingston NV3 500 GB, M.2 2280', 'Boot JetPack from NVMe SSD; keep ≥ 100 GB free for rosbags, offload previous day logs.', 'New unit with invoice and warranty. Jetson devkit ships without SSD (verify). Stores OS and rosbags.'],
  jet_dc_cable: ['10 A 5.5×2.5 mm DC plug cable (Jetson power feed)', 'Verify Jetson barrel jack dimensions (5.5×2.5 mm) and centre-positive polarity by multimeter; secure loose plug with glue/tie.', 'Cut off cigarette-lighter plug and use barrel cable. Confirm 5.5×2.5 mm jack size.'],
  cam: ['Camera: Logitech C922 (new, warranty)', 'Lock exposure, gain, and white balance via v4l2-ctl; clean lens; record 1-min test video under shaded park trees.', 'Secondary lane vision & QR scan. Lock exposure manually.'],
  gnss: ['GPS: Radiolink TS100 M8N', 'Achieve cold-start fix outdoors ≥ 15 min before round; save 5 Hz + 115200 baud UBX config permanently; fit metal shield & ground plane.', 'Single-band GNSS. Mount on top with metal shield + ground plane (Istrobotics practice).'],
  nano: ['Arduino Nano V3', 'Bind stable port (/dev/robot_nano) via udev; sequential sonar triggering, debounced loading button, relays off at boot, watchdog enabled.', 'Handles BNO085, sonars, loading button, and relays. Listed "In stock".'],
  sonar: ['Waterproof ultrasonic JSN-SR04T (qty 3)', 'Avoid simultaneous firing (crosstalk); range-test against wet grass, curbs, and legs; keep PCBs inside dry enclosure.', '19 KM each. Covers low curbs and lidar vertical blind spot (TERAKATA lesson).'],
  lm2596: ['DC-DC LM2596HVS buck (4.5–53 V in, 3 A)', 'Trim to 24.0 V and 12.0 V before connecting loads, lock trimpots; verify output at both 30 V and 42 V input.', 'One 24 V (contactor coil), one 12 V (siren & lamp).'],
  mcb: ['DC MCB breaker, up to 500 V DC, request 2P C20', 'Label + and − polarity clearly; use as main power switch; verify terminal screw torque.', 'Main isolator and pack fuse. Ask seller for pole count; DC MCBs are polarized.'],
  estop: ['E-stop: Schneider XA2ES542, Ø40 mm red mushroom, 1NC', 'Check for homologation: press -> contactor drops, wheels freewheel; twist-release -> board turns back on via power button. Test before every round.', 'Rule: red, fixed, min 2 cm diameter.'],
  cont: ['Contactor, 24 V DC coil, 12 A (AC-3)', 'Wire 3 main poles in series; test coil pull-in/drop-out at 36 V and aux contact 13-14 feedback; electrician sign-off required.', '36 V DC breaking capacity UNVERIFIED. Electrician sign-off needed.'],
  btn: ['Loading button: Schneider XA2EA31, green, 22 mm', 'Mount where referee sees it clearly, labelled "LOAD DONE"; test 50 ms debounce in Nano firmware.', 'Referee signals end of loading with this button.'],
  relay: ['Relay module OKY3011 (1-channel)', 'Measure trigger polarity (LOW/HIGH active); confirm relays stay open during Nano boot.', 'Drives siren and signal lamp.'],
  siren: ['12 V 105 dB siren', 'Verify audible at 10 m outdoors; arrival signal combines sound + lamp.', 'Required arrival signal per rules.'],
  lamp: ['12 V signal lamp', 'Measure dimensions, weigh, measure current draw with multimeter and update power.json; test blink pattern.', 'Required lamp for non-penalized voluntary stop / arrival.'],
  xt60: ['XT60H connector pair', 'Heat-shrink solder joints, mark polarity; battery side uses female housing. Cycle 20× to verify retention.', '5 KM each.'],
  wire12: ['12 AWG silicone wire', 'Order red and black separately; crimp 4 mm² ferrules and pull-test every termination.', 'Exact length unstated in listing.'],
  stlink: ['ST-Link V2 programmer', 'Pre-install STM32CubeProgrammer/OpenOCD on field laptop; rehearse flashing EFeru FOC once before travel.', 'Used to flash EFeru FOC firmware onto hoverboard board.'],
  cp2102: ['USB-UART CP2102 adapter', 'Assign udev rules by serial number (or by hub port path if serials match).', 'One for hoverboard USART2, one for GNSS M8N.'],
  hub: ['Gembird 7-port USB hub', 'Screw-mount hub and strain-relieve cables; verify zero Jetson USB disconnects in dmesg when lidar starts.', 'Loose USB hub ended Short Circuits 2023: keep leads short and anchored.'],
  gamepad: ['Wired Xbox 360 controller', 'Verify deadman button works in manual mode; unplug before autonomous rounds.', 'Manual drive and data logging. Used, wired USB.'],
  caster: ['Rear swivel caster 200 mm ("200/50/100")', 'Grease swivel race, lock-nut bolts; test on gravel in April for jamming.', 'New unit. Check material & load rating with seller; pneumatic 200 mm preferred if found.'],
  solder_kit: ['Field repair kit (soldering iron, solder, multimeter)', 'Pack iron, solder, heat-shrink, spare XT60, spare fuses, and fresh multimeter battery in race case.', ''],
  lidar: ['Lidar: Slamtec RPLidar C1 (360°, dToF, 12 m)', 'Check box contents for USB UART adapter; tie cable cleanly to mast; record sunlight test (40 klux spec).', 'In stock. Listing does not confirm USB adapter inclusion.'],
  pololu: ['12 V buck: Pololu D36V50F12 (50 V max in, 4.5 A)', 'Load-test Jetson at MAXN across 42 V full and 30 V empty pack; verify rail stays solid.', 'On backorder: check lead time. Handles 42 V peak; powers Jetson only. Verify Jetson DC barrel input range.'],
  imu: ['IMU: Adafruit 4754 BNO085 9-DOF (I²C, UART-RVC)', 'Mount on rubber dampers; calibrate magnetometer on site with motors active; test spare BNO085 with identical code. Check Nano SRAM headroom for SH-2 driver; use Jetson I²C or UART-RVC if tight.', 'Ex-VAT unit price, high stock. Second unit is spare (Unidroids IMU failed 14 days pre-race).'],
  jet: ['Computer: NVIDIA Jetson Orin Nano Super Dev Kit (8 GB, EU SKU)', 'Fix power mode (15 W / 25 W); auto-start time sync & rosbag on boot onto NVMe SSD for sudden power-cut resilience.', 'In stock (check qty). ~67 TOPS INT8 sparse, 7-25 W. Requires separate #5 NVMe SSD.'],
  um980: ['ArduSimple simpleRTK3B UM980 board (no antenna)', 'Order only if Stage 2 RTK gate approves.', 'Ex-VAT. Same UM980 receiver module used by Unidroids.'],
  rtk_ant: ['ArduSimple triple-band survey GNSS antenna (L1/L2/L5, IP66)', 'Order only if Stage 2 RTK gate approves.', 'Ex-VAT, 6-week lead time. TNC female — match pigtail connector on UM980 board.'],
  chassis: ['Chassis: square steel tubing & welding (workshop), 2nd-axle plates, masts', 'Inspect welds for cracks; eliminate mast wobble; use locknuts on deck and enclosure fasteners.', 'Marked "No link" on site; amount is approximate and excluded from linked totals.'],
  cradle: ['Keg cradle: lipped HDPE base + straps, tool-free loading', 'Referee must load/unload keg tool-free; verify keg stays secure on ≥ 10° ramp.', 'Marked "No link" on site; amount is approximate and excluded from linked totals.'],
  small_parts: ['Fasteners, ties, heat-shrink, GNSS metal shield/ground plane, IMU dampers', 'Carry spare screws and zip-tie box in race toolkit.', 'Marked "No link" on site; amount is approximate and excluded from linked totals.'],
  fuse_holders: ['Inline fuse holders + 5 A, 1 A, 2 A fuses & spares (≥ 58 V DC rated)', 'Verify ≥ 58 V DC rating on fuse body and datasheet (NOT 32 V automotive fuses). Carry 2 spares per rating.', null],
  din_rail: ['DIN rail 35 mm (~160 mm) + end stops', 'Bolt rail to enclosure floor with 3 screws.', null],
  terminal_blocks: ['DIN terminal blocks 4 mm² × 8 + bridges (+36 V & 0 V busbars)', 'Verify tight jumpers; label + busbar red and 0 V busbar blue/black.', null],
  glands: ['M16 cable glands (front wall ×2, deck ×2) + rubber grommets', 'Tighten glands; run spray/hose test so rain cannot enter dry box.', null],
  tie_mounts: ['Adhesive/screw cable tie bases ~60 pcs + zip ties', 'Re-tighten or replace loosened ties after 10-min gravel vibration test.', null],
  wire_18: ['18 AWG red/black wire (Jetson power feed, ~1 m)', '', null],
  wire_20: ['20 AWG dark blue, yellow, black wire (E-stop loop, 12 V aux, ~5 m)', '', null],
  dupont: ['Dupont jumper kit, ferrule assortment 0.25–4 mm², heat-shrink', '', null],
  usb_ext: ['USB-A extension 0.3 m ×2 (CP2102s), mini-USB 0.3 m (Nano), 24 AWG power USB cable (lidar)', '', null],
  stemma_cable: ['STEMMA QT (JST-SH 4-pin) to female Dupont cable', '', null],
  nano_terminal: ['Arduino Nano screw-terminal breakout shield (5 V / GND bus)', 'Check terminal screw tightness.', null],
  gnss_ext: ['GNSS extension cable, shielded 4-core ~1.6 m', '', null],
  lidar_usb_adapter: ['RPLidar C1 USB UART adapter (buy separately if omitted from box)', 'Check box contents on delivery.', null],
  pololu_cap: ['33–100 µF 63 V electrolytic capacitor (Pololu input close to VIN)', '', null],
  pololu24_alt: ['Option: Pololu D42V55F24 24 V buck (alternative to LM2596 24 V; not in BOM)', '', null],
  estopbox_alt: ['Option: Schneider XALK01 E-stop box (surface mount instead of deck cutout)', '', null],
  usb_power_5v: ['Option: 5 V 3 A regulator for USB hub, or plug lidar + camera directly into Jetson ports', '', null],
  barrel: ['5 L keg (full) — provided by organizer', 'Run slope (10°) and braking tests with a practice 5 L keg (5.6 kg).', null],
  can: ['500 ml can — 1/10th category (unused)', '', null]
};

export const FEE_LINE_EN = {
  'Kargo (tahmin, 25 EUR)': ['Shipping (est., 25 EUR)', 'Verify shipping to BiH at checkout (estimate)'],
  'Kargo (tahmin, 20 EUR)': ['Shipping (est., 20 EUR)', 'Verify BiH shipping rate at checkout (estimate)'],
  'Kargo (100 USD üstü uluslararası standart kargo ücretsiz)': ['Shipping (free intl. standard over $100 USD)', 'Not tested at Arrow BiH checkout (estimate)'],
  'Gümrük %2,5 (mal + kargo)': ['Customs 2.5% (goods + shipping)', 'Rate estimate'],
  'KDV %17 (mal + kargo + gümrük)': ['VAT 17% (goods + shipping + customs)', 'Page does not specify whether EU VAT is included'],
  'Posta / acente işlem ücreti': ['Postal / brokerage handling fee', 'estimate'],
  'Kargo 20 EUR + gümrük %2,5 + KDV %17 + işlem': ['Shipping 20 EUR + 2.5% duty + 17% VAT + handling', '39.12 + 30.85 + 215.02 + 30 estimate'],
  'Düzeltme: FBiHPOS kaydı (tek seferlik) + kullanım tarifesi': ['RTK correction: FBiHPOS registration (one-time) + usage tariff', 'Fee amount unverified; user handles application and payment']
};

export const VAT_NOTES_EN = [
  'RobotShop EU row: page note states "Does not specify whether EU VAT is included." If 75.90 EUR and 43.95 EUR already include EU VAT, adding 17% BiH VAT (49.37 KM) double-counts VAT. Numbers kept as published.',
  'DigiKey row: unit price listed ex-VAT. If DigiKey Ireland charges Irish VAT on BiH delivery (unverified at checkout), 17% BiH VAT (25.30 KM) would double-count VAT. Numbers kept as published.'
];

export const NOLINK_NOTES_EN = [
  'Hoverboard guaranteed 8.5" wheels: 0 listings on olx.ba; ask seller for wheel diameter.',
  'Pneumatic 200 mm swivel caster: 0 listings on olx.ba.',
  'Low-cost RTK option (Unidroids, AliExpress UM980 + patch antenna): ~520 KM incl. import (est.), vendor link unverified.'
];

/* ==================== Autonomy module ==================== */

export const BEH_EN = {
  bosta: 'idle',
  bekle_qr: 'waiting loading QR',
  qr_oku: 'reading QR',
  konum_bekle: 'waiting GNSS fix',
  hizalama: 'start: heading align',
  git: 'on route',
  kavsak: 'junction',
  yanasma: 'approaching goal',
  engel_bekle: 'waiting for obstacle / ped.',
  kacinma: 'in-path avoidance',
  geri: 'backing up',
  yeniden_planla: 'replanning',
  yeniden_konum: 'relocalising',
  yuk_bekle: 'waiting for load',
  bosaltma_bekle: 'waiting for unload',
  donus: 'returning to service',
  bitti: 'mission complete',
  vazgecti: 'voluntary stop',
  ariza: 'fault (Jetson rebooting)',
  acil_stop: 'E-STOP',
  sensor_bekle: 'waiting sensor data',
  durdu: 'stopped',
  yerinde_don: 'turning in place',
  sikisti: 'stuck'
};

export const GOAL_EN = { L: 'loading', U: 'unloading', S: 'service area' };

export const STOP_EN = {
  baslangic_kapali: 'path blocked at start',
  ilerleme_yok: 'no progress',
  konum_belirsiz: 'pose uncertain',
  konum_kayip: 'pose lost',
  konum_yok: 'no pose fix',
  lidar_yok: 'no lidar data',
  qr_okunamadi: 'QR unreadable',
  rota_yok: 'no route found',
  sure_bitti: 'time up',
  yol_kapali: 'path blocked',
  yukleme_yok: 'not loaded',
  estop: 'E-STOP pressed',
  drive_off: 'drive ended',
  kullanici: 'stopped by user',
  restart: 'restarted',
  stopped: 'stopped',
  team_intervention: 'team intervention',
  bitti: 'finished'
};

export const AUTO_MODE_EN = {
  idle: 'idle',
  run: 'running',
  wait_load: 'waiting load',
  wait_unload: 'waiting unload',
  returning: 'returning',
  stopped: 'stopped',
  fault: 'fault'
};

export const PARAM_GROUPS_EN = {
  hiz: 'Speed',
  izle: 'Path following',
  guv: 'Safety & recovery',
  gor: 'Mission',
  sen: 'Sensors (on/off)',
  ort: 'Environment & sensor errors'
};

export const PARAM_LABEL_EN = {
  'stack.v_cruise_mps': 'Cruise speed',
  'stack.v_approach_mps': 'Approach speed',
  'stack.v_junction_mps': 'Junction speed',
  'drive.planner_limits_default.a_max_mps2': 'Acceleration limit',
  'drive.planner_limits_default.decel_max_mps2': 'Deceleration limit',
  'drive.planner_limits_default.lat_accel_max_mps2': 'Lateral accel limit',
  'stack.lookahead_min_m': 'Lookahead (min)',
  'stack.lookahead_k_s': 'Lookahead gain',
  'stack.keep_right_m': 'Keep-right offset',
  'stack.edge_margin_m': 'Path edge margin',
  'stack.lane_gain': 'Lane correction weight',
  'stack.safety_dist_m': 'Safety distance',
  'stack.side_clear_m': 'Side clearance',
  'stack.wait_obstacle_s': 'Obstacle/ped. wait',
  'stack.backup_m': 'Backup distance',
  'stack.max_replans': 'Max replans',
  'stack.stall_s': 'Give-up if stalled',
  'stack.load_wait_s': 'Give-up waiting load (0 = off)',
  'stack.qr_wait_s': 'Give-up if QR unreadable',
  'stack.blind_growth_m_per_m': 'Blind drift growth',
  'stack.blind_stop_s': 'Stop if uncertain w/o lane (0 = off)',
  'stack.max_pos_sd_m': 'Max pose uncertainty',
  'stack.sonar_min_valid_m': 'Sonar min valid range',
  'stack.arrive_radius_m': 'Arrival radius (goal)',
  'stack.repeat': 'Repeat delivery',
  'stack.align_dist_m': 'Start alignment leg',
  'stack.use_gnss': 'GNSS (M8N)',
  'stack.use_imu': 'IMU (BNO085)',
  'stack.use_odom': 'Wheel odometry',
  'stack.use_lidar': 'Lidar (C1)',
  'stack.use_camera': 'Camera lane (C922)',
  'stack.use_sonar': 'Sonar (JSN-SR04T)',
  'stack.imu_mode': 'IMU heading source',
  'stack.canopy': 'GNSS tree canopy',
  'stack.weather': 'Weather (sensor effect)',
  'gnss.error_model.canopy_classes.stromovka.sigma_m': 'GNSS noise σ (Stromovka)',
  'gnss.jumps.magnitude_m': 'GNSS jump magnitude',
  'imu.game_rotation_vector.heading_drift_deg_per_min': 'IMU heading drift',
  'camera.confidence_model.conf_min': 'Camera confidence threshold',
  'camera.confidence_model.p_fp_dark_patch_per_frame': 'Camera false-lane rate',
  'odometry.scale_error_fraction': 'Odometry scale error',
  'lidar.sunlight_model.range_factor_in_direct_sun': 'Lidar range (sunlight)',
  'sonar.beam_full_angle_deg': 'Sonar beam angle'
};

export const PARAM_OPT_EN = {
  auto: 'auto',
  yes: 'always',
  no: 'never',
  game: 'game rotation vector (no north)',
  rv9: '9-axis (magnetometer)',
  open: 'open',
  stromovka: 'Stromovka',
  avenue: 'tree avenue',
  dense: 'dense woods',
  '': 'default (sunny)',
  sunny: 'sunny',
  overcast: 'overcast',
  rain: 'rain',
  low_sun: 'low sun'
};

/* ==================== Race module ==================== */

export const WEATHER_EN = {
  sunny: 'Sunny (2026 race day)',
  overcast: 'Overcast',
  rain: 'Rain',
  low_sun: 'Low sun (camera glare)'
};

export const PRESET_EN = {
  tam_tur_2026: ['2026 full round', 'Round 1, 2026 loading & unloading QR points, sunny weather, 11 rival robots, park visitors (density est.).'],
  tum_gun: ['Full day (pre-round + 4 rounds)', 'Pre-round + 4 scored rounds back to back; total is sum of 4 rounds. Waits/charging between rounds unmodelled.'],
  kalabalik_park: ['Crowded park', 'Visitor density 2.5× (above est.). Tests pedestrian detection, waiting, and passing on the right.'],
  gnss_kotu: ['Poor GNSS / dense canopy', 'Dense forest GNSS class, sigma 5 m. 2026: GNSS jumped onto wrong path (R-team). Needs autonomy module.'],
  yagmur: ['Wet ground / rain', 'Wet surface (1.6× slip), rain reflections in lidar, sonar attenuation, fewer visitors. Values are estimates.'],
  alcak_gunes: ['Low sun (Round 4)', 'Round 4 at 16:00, sun 27.6° elevation: camera glare and long shadows.'],
  kamera_kor: ['Camera blind', 'Camera image lost at 120 s; continues using GNSS + OSM without lane following.'],
  lidar_ariza: ['Lidar failure', 'Lidar stops publishing at 120 s; obstacles detected by sonar only.'],
  yanlis_qr: ['Wrong QR entered', 'Team enters unloading QR instead of loading QR at start (2026 R3, Unidroids). No second chance (default).'],
  yukleme_sikisma: ['Loading deadlock', 'Round 4: loading zone near polygon edge (~2 m from ±2 m trace). Rivals arrive together and hold (2026 R4 deadlock).'],
  dusuk_batarya: ['Low battery', 'Round starts at 25% SoC (harness model). 2026: Jetson brownout under load (Istrobotics R4).'],
  yapay_engel: ['Artificial obstacles', 'Banana box and standing figurant placed on loading leg (rules artificial obstacles). Contact −5 pts.'],
  yol_kapali: ['Path blocked', 'Barrier across middle of loading leg: robot must reroute (2026: OSM gap, way 1559408577).'],
  bolge_5m: ['5 m goal zone', 'English rules text says "10 m diameter": zone radius 5 m. Requires tighter arrival signal.']
};

export const NIGHT_NOTE_EN = 'No night runs: Robotour rounds run 09:00–16:30 (2026 schedule); night conditions do not occur in competition.';

export const PHASE_EN = {
  service: 'In service area',
  to_load: 'Driving to loading zone',
  at_load: 'Loading (referee)',
  to_unload: 'Driving to unloading zone',
  at_unload: 'Unloading (referee)',
  after_delivery: 'Delivery done, awaiting decision',
  to_load2: 'Driving to 2nd loading',
  at_load2: '2nd loading',
  to_unload2: 'Driving to 2nd unloading',
  at_unload2: '2nd unloading',
  returning: 'Returning to service area',
  ended: 'Trial ended'
};

export const STAGE_EN = {
  enter_autonomous: 'Entered autonomous area',
  reach_loading: 'Reached loading zone',
  loaded: 'Loaded',
  reach_unloading: 'Reached unloading zone',
  unloaded: 'Unloaded',
  return_service_after_delivery: 'Returned to service area after delivery',
  repeat_delivery_complete: '2nd delivery (complete)',
  return_to_first_loading_only: 'Returned to 1st loading only'
};

export const REASON_EN = {
  completed: ['Mission completed', 'Robot returned to the service area after delivery.'],
  time_up: ['Time expired', '60-minute round time elapsed; earned points are kept.'],
  stalled: ['Robot stalled, removed by team', 'Robot failed to advance 1 m within stall timeout; team removed it (timeout is an estimate; rules permit carry-back only inside service/semi zones). No penalty, trial ends.'],
  traffic_block: ['Blocked traffic', 'Blocked another robot and failed to move ±1 m within 60 s after accusation; stopped per rules and removed by team.'],
  off_path: ['Off path (-5)', 'Robot left park path; -5 pts, trial ends and team retrieves robot (rule). Path width is mostly estimated on map, so border ruling is an estimate.'],
  obstacle_contact: ['Obstacle contact (-5)', 'Robot touched an obstacle (person, box, bench, rival robot); trial ends.'],
  estop_used: ['E-stop pressed (-5)', 'E-stop triggered; trial ends. Treating remote stop as E-stop (-5) is an estimate (rules do not state it explicitly).'],
  left_competition_polygon: ['Left competition polygon (-5, est.)', 'Robot exited competition polygon; stopped by E-stop. -5 penalty derived from "similar to leaving path" (estimate).'],
  voluntary_stop_with_indication: ['Voluntary stop (indicated)', 'Robot stopped itself and lit signal lamp (no penalty, trial ends).'],
  false_accusation_3rd: ['Third false accusation', 'Our team raised a third unfounded traffic-block claim; our robot was stopped per rules.'],
  team_gave_up: ['Team could not resume', 'Team carried robot back to start, but autonomy could not resume; trial ends.'],
  stopped: ['Test stopped', 'Run stopped by user.'],
  drive_off: ['Drive ended', 'Drive mode turned off; test stopped.']
};

export const FM_EN = {
  loading_point_hard_access: 'Round 1: loading zone sat in an awkward triangle; one team stalled on the final turn.',
  near_miss_loading: 'Teams drove well yet missed the loading zone by a narrow margin.',
  hardware_failure_motor_driver: 'Round 2: motor drivers (H-bridge) burned out, 1 pt.',
  wrong_qr_at_start: 'Round 3: team scanned the unloading QR at start; judges granted a second chance.',
  loading_point_deadlock: 'Round 4: loading point sat near polygon edge; four robots deadlocked face-to-face.',
  head_on_collision: 'Round 4: faster robot braked too late and collided head-on with another.',
  gnss_cluster_interference: 'Round 4: GNSS degraded heavily next to clustered robots.',
  wrongway_reversal_lockup: 'Round 1: robot locked up turning around, losing return points.',
  left_map: 'Round 2: robot left the map, 1 pt.',
  off_path_on_reversal: 'Round 3: robot ran off-path while reversing, 11 pts.',
  low_voltage_shutdown: 'Round 4: Jetson shut down on low UPS voltage, 11 pts.',
  gps_jump_to_wrong_path: 'GNSS jumped onto an adjacent path; robot failed to reconnect to route.',
  speed_safety_intervention: 'Round 4: judge forbade fast driving between restaurant tables.',
  osm_map_gap: 'OSM path had a gap (way 1559408577); robot tried crossing restaurant patio.'
};

export const WSRC_EN = {
  tag: 'OSM width tag',
  default_estimate: 'default by path type (estimate)',
  module_estimate: 'module default (estimate)'
};

if (typeof window !== 'undefined') {
  window.SIM_I18N = {
    getLang, isEn, setLang, t, fmt, fmtN, fmtKM, partLabel, entityName, onLang
  };
}
