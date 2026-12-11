// sim/autonomy/params.js
// Parameter store for the autonomy module.
//
// Two sources share one path namespace:
//   * realism.json (sim/data/realism.json, schema robotour-sim3d-realism/1): sensor and drive models.
//     A dict with both "value" and "basis" is a parameter object; read its .value.
//   * "stack.*": our own Jetson stack tunables (planner, controller, safety, behaviours). They do not
//     exist in realism.json; every default here is a team estimate ("tahmin") until measured on the robot.
//
// Overrides are a flat object keyed by JSON path, as realism.json interface_for_sim.overrides describes,
// e.g. { 'gnss.error_model.canopy_classes.avenue.sigma_m.value': 4, 'stack.v_cruise_mps': 0.8 }.
// The trailing ".value" is optional.

/** Stack tunables exposed to the "Ek testler" editor. All are estimates (basis 'estimate'). */
export const STACK_DEFAULTS = {
  // speeds (m/s, m/s²)
  v_cruise_mps: 1.0, v_approach_mps: 0.45, v_junction_mps: 0.6, v_align_mps: 0.4, w_turn_radps: 0.6,
  // path following
  lookahead_min_m: 1.2, lookahead_max_m: 3.0, lookahead_k_s: 1.2,
  keep_right_m: 0.15, edge_margin_m: 0.25, lane_gain: 1.0, lane_max_angle_deg: 30,
  // safety and recovery
  // brake_decel_mps2: EFeru speed loop braking to a lower command (motor braking, traction-limited in the core); estimate
  brake_decel_mps2: 1.5,
  safety_dist_m: 0.6, side_clear_m: 0.2, wait_obstacle_s: 10, backup_m: 0.6,
  max_replans: 6, stall_s: 90, blind_stop_s: 20, blind_growth_m_per_m: 0.02, qr_wait_s: 45, load_wait_s: 150, max_pos_sd_m: 4.0, reloc_s: 8,
  sonar_min_valid_m: 0.3, sonar_confirm: 2, sonar_memory_s: 2.5,
  // mission
  arrive_radius_m: 3.0, repeat: 'auto', repeat_margin_s: 300, align_dist_m: 4.0,
  round_s: 3600, reboot_s: 60, qr_print_m: 0.15,
  // estimator tuning (the stack's own model of its sensors; deliberately separate from the truth models)
  ekf_gnss_white_sd_m: 0.4, ekf_gnss_bias_sd_m: 2.5, ekf_gnss_bias_tau_s: 1000,
  ekf_imu_sd_deg: 1.0, ekf_imu_drift_deg_per_min: 1.0, ekf_odom_sd_per_sqrt_m: 0.1, ekf_yawrate_sd_dps: 1.0,
  odom_bias_corr: 0.05,
  // sensors on/off and modes
  use_gnss: true, use_imu: true, use_odom: true, use_lidar: true, use_camera: true, use_sonar: true,
  imu_mode: 'game',            // 'game' (BNO085 game rotation vector, no north) | 'rv9' (9-axis, magnetometer)
  canopy: 'auto',              // 'auto' | 'open' | 'stromovka' | 'avenue' | 'dense'
  weather: '',                 // '' = realism default preset | sunny | overcast | rain | low_sun
  time_local: '',              // '' = the round start time from realism event.rounds_local
  // sensor-side estimates that realism.json does not cover (marked as estimates in the UI)
  sonar_ground_echo_p: 0.5, shadow_frac_open: 0.05, shadow_frac_stromovka: 0.25, shadow_frac_avenue: 0.5, shadow_frac_dense: 0.7
};

/**
 * Descriptor list for the UI and for the race "Ek testler" editor.
 * kind: 'num' | 'bool' | 'enum'. Paths starting with "stack." are ours; others point into realism.json,
 * where min/max/unit/basis come from the parameter object itself.
 */
export const PARAM_UI = [
  { g: 'hiz', path: 'stack.v_cruise_mps', label: 'Seyir hızı', unit: 'm/s', min: 0.2, max: 2.0, step: 0.05 },
  { g: 'hiz', path: 'stack.v_approach_mps', label: 'Yanaşma hızı', unit: 'm/s', min: 0.15, max: 1.0, step: 0.05 },
  { g: 'hiz', path: 'stack.v_junction_mps', label: 'Kavşak hızı', unit: 'm/s', min: 0.2, max: 1.5, step: 0.05 },
  { g: 'hiz', path: 'drive.planner_limits_default.a_max_mps2', label: 'Hızlanma sınırı', unit: 'm/s²' },
  { g: 'hiz', path: 'drive.planner_limits_default.decel_max_mps2', label: 'Yavaşlama sınırı', unit: 'm/s²' },
  { g: 'hiz', path: 'drive.planner_limits_default.lat_accel_max_mps2', label: 'Yanal ivme sınırı', unit: 'm/s²' },
  { g: 'izle', path: 'stack.lookahead_min_m', label: 'İleri bakış (en az)', unit: 'm', min: 0.5, max: 3, step: 0.1 },
  { g: 'izle', path: 'stack.lookahead_k_s', label: 'İleri bakış kazancı', unit: 's', min: 0, max: 3, step: 0.1 },
  { g: 'izle', path: 'stack.keep_right_m', label: 'Sağdan gitme payı', unit: 'm', min: 0, max: 1.5, step: 0.05 },
  { g: 'izle', path: 'stack.edge_margin_m', label: 'Yol kenarı payı', unit: 'm', min: 0, max: 0.8, step: 0.05 },
  { g: 'izle', path: 'stack.lane_gain', label: 'Şerit düzeltme ağırlığı', unit: '×', min: 0, max: 3, step: 0.1 },
  { g: 'guv', path: 'stack.safety_dist_m', label: 'Güvenlik mesafesi', unit: 'm', min: 0.2, max: 2, step: 0.05 },
  { g: 'guv', path: 'stack.side_clear_m', label: 'Yan açıklık', unit: 'm', min: 0.05, max: 0.8, step: 0.05 },
  { g: 'guv', path: 'stack.wait_obstacle_s', label: 'Engel/yaya bekleme', unit: 's', min: 0, max: 60, step: 1 },
  { g: 'guv', path: 'stack.backup_m', label: 'Geri çekilme', unit: 'm', min: 0, max: 2, step: 0.1 },
  { g: 'guv', path: 'stack.max_replans', label: 'En çok yeniden plan', unit: '', min: 0, max: 20, step: 1 },
  { g: 'guv', path: 'stack.stall_s', label: 'İlerleme yoksa vazgeç', unit: 's', min: 20, max: 600, step: 10 },
  { g: 'guv', path: 'stack.load_wait_s', label: 'Yükleme gelmezse vazgeç (0 = kapalı)', unit: 's', min: 0, max: 600, step: 10 },
  { g: 'guv', path: 'stack.qr_wait_s', label: 'Boşaltma QR okunamazsa vazgeç', unit: 's', min: 10, max: 300, step: 5 },
  { g: 'guv', path: 'stack.blind_growth_m_per_m', label: 'Şeritsiz konum hatası büyümesi', unit: 'm/m', min: 0, max: 0.1, step: 0.005 },
  { g: 'guv', path: 'stack.blind_stop_s', label: 'Şerit yokken konum belirsizse dur (0 = kapalı)', unit: 's', min: 0, max: 120, step: 5 },
  { g: 'guv', path: 'stack.max_pos_sd_m', label: 'Konum belirsizliği sınırı', unit: 'm', min: 1, max: 10, step: 0.5 },
  { g: 'guv', path: 'stack.sonar_min_valid_m', label: 'Sonar en kısa geçerli', unit: 'm', min: 0.2, max: 1, step: 0.05 },
  { g: 'gor', path: 'stack.arrive_radius_m', label: 'Varış yarıçapı (hedefe)', unit: 'm', min: 0.5, max: 8, step: 0.5 },
  { g: 'gor', path: 'stack.repeat', label: 'İkinci teslimat', kind: 'enum', options: [['auto', 'süre yeterse'], ['yes', 'her zaman'], ['no', 'hiç']] },
  { g: 'gor', path: 'stack.align_dist_m', label: 'Başlangıç hizalama yolu', unit: 'm', min: 2, max: 10, step: 0.5 },
  { g: 'sen', path: 'stack.use_gnss', label: 'GNSS (M8N)', kind: 'bool' },
  { g: 'sen', path: 'stack.use_imu', label: 'IMU (BNO085)', kind: 'bool' },
  { g: 'sen', path: 'stack.use_odom', label: 'Teker odometrisi', kind: 'bool' },
  { g: 'sen', path: 'stack.use_lidar', label: 'Lidar (C1)', kind: 'bool' },
  { g: 'sen', path: 'stack.use_camera', label: 'Kamera şerit (C922)', kind: 'bool' },
  { g: 'sen', path: 'stack.use_sonar', label: 'Sonar (JSN-SR04T)', kind: 'bool' },
  { g: 'sen', path: 'stack.imu_mode', label: 'IMU yön kaynağı', kind: 'enum', options: [['game', 'oyun dönüş vektörü (kuzeysiz)'], ['rv9', '9 eksen (manyetometre)']] },
  { g: 'ort', path: 'stack.canopy', label: 'GNSS ağaç örtüsü', kind: 'enum', options: [['auto', 'parkura göre'], ['open', 'açık'], ['stromovka', 'Stromovka'], ['avenue', 'ağaçlı yol'], ['dense', 'sık ağaç']] },
  { g: 'ort', path: 'stack.weather', label: 'Hava (sensör etkisi)', kind: 'enum', options: [['', 'varsayılan (güneşli)'], ['sunny', 'güneşli'], ['overcast', 'bulutlu'], ['rain', 'yağmur'], ['low_sun', 'alçak güneş']] },
  { g: 'ort', path: 'gnss.error_model.canopy_classes.stromovka.sigma_m', label: 'GNSS sapma σ (Stromovka)', unit: 'm' },
  { g: 'ort', path: 'gnss.jumps.magnitude_m', label: 'GNSS sıçrama büyüklüğü', unit: 'm' },
  { g: 'ort', path: 'imu.game_rotation_vector.heading_drift_deg_per_min', label: 'IMU yön kayması', unit: '°/dk' },
  { g: 'ort', path: 'camera.confidence_model.conf_min', label: 'Kamera güven eşiği', unit: '' },
  { g: 'ort', path: 'camera.confidence_model.p_fp_dark_patch_per_frame', label: 'Kamera yanlış yol olasılığı', unit: '/kare' },
  { g: 'ort', path: 'odometry.scale_error_fraction', label: 'Odometri ölçek hatası', unit: '' },
  { g: 'ort', path: 'lidar.sunlight_model.range_factor_in_direct_sun', label: 'Lidar menzil (güneşte)', unit: '×' },
  { g: 'ort', path: 'sonar.beam_full_angle_deg', label: 'Sonar huzme açısı', unit: '°' }
];

export const PARAM_GROUPS = { hiz: 'Hız', izle: 'Yol izleme', guv: 'Güvenlik ve kurtarma', gor: 'Görev', sen: 'Sensörler (aç/kapa)', ort: 'Ortam ve sensör hataları' };

const isParam = (o) => o && typeof o === 'object' && !Array.isArray(o) && 'value' in o && 'basis' in o;
const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

export class Params {
  /** @param {object|null} realism parsed realism.json, or null (then only call-site defaults apply) */
  constructor(realism) {
    this.R = clone(realism) || {};
    this.R0 = clone(realism) || {};
    this.stack = { ...STACK_DEFAULTS };
    this.overrides = {};
    this.source = realism ? 'sim/data/realism.json' : 'fallback';
  }

  /** Raw node at a dotted path ("stack.x" or a realism path). Returns undefined when absent. */
  node(path) {
    const parts = String(path).split('.');
    if (parts[0] === 'stack') return this.stack[parts.slice(1).join('.')];
    let o = this.R;
    for (const k of parts) { if (o == null || typeof o !== 'object') return undefined; o = o[k]; }
    return o;
  }

  /** Value at a path: unwraps parameter objects, falls back to def when the path is missing or not finite. */
  get(path, def) {
    let v = this.node(String(path).replace(/\.value$/, ''));
    if (isParam(v)) v = v.value;
    if (v === undefined || v === null) return def;
    if (typeof def === 'number' && !(typeof v === 'number' && isFinite(v))) return def;
    return v;
  }

  /** Full parameter object (value/min/max/unit/basis/src) for a realism path, or null. */
  meta(path) {
    const v = this.node(String(path).replace(/\.value$/, ''));
    return isParam(v) ? v : null;
  }

  /** Apply one override. Unknown realism paths are ignored and reported (returns false). */
  set(path, value) {
    path = String(path).replace(/\.value$/, '');
    const parts = path.split('.');
    if (parts[0] === 'stack') {
      const k = parts.slice(1).join('.');
      if (!(k in STACK_DEFAULTS)) return false;
      const d = STACK_DEFAULTS[k];
      this.stack[k] = typeof d === 'number' ? +value : typeof d === 'boolean' ? (value === true || value === 'true' || value === 1 || value === '1') : String(value);
      this.overrides[path] = this.stack[k];
      return true;
    }
    let o = this.R;
    for (let i = 0; i < parts.length - 1; i++) { if (o == null || typeof o !== 'object') return false; o = o[parts[i]]; }
    const last = parts[parts.length - 1];
    if (o == null || typeof o !== 'object' || !(last in o)) return false;
    if (isParam(o[last])) o[last].value = typeof o[last].value === 'number' ? +value : value;
    else if (typeof o[last] === 'number') o[last] = +value;
    else return false;
    this.overrides[path] = value;
    return true;
  }

  /** Apply a flat override object; returns the list of rejected keys. */
  apply(over) {
    const bad = [];
    for (const [k, v] of Object.entries(over || {})) if (!this.set(k, v)) bad.push(k);
    return bad;
  }

  /** Back to realism.json and STACK_DEFAULTS. */
  reset() { this.R = clone(this.R0) || {}; this.stack = { ...STACK_DEFAULTS }; this.overrides = {}; }

  /** UI descriptors with current value and range. Realism ranges come from the parameter object. */
  describe() {
    return PARAM_UI.map((d) => {
      const m = d.path.startsWith('stack.') ? null : this.meta(d.path);
      return {
        ...d,
        kind: d.kind || 'num',
        value: this.get(d.path, d.path.startsWith('stack.') ? STACK_DEFAULTS[d.path.slice(6)] : null),
        min: d.min ?? (m ? m.min : undefined), max: d.max ?? (m ? m.max : undefined),
        unit: d.unit ?? (m ? m.unit : ''),
        basis: d.path.startsWith('stack.') ? 'estimate' : (m ? m.basis : 'unknown'),
        missing: !d.path.startsWith('stack.') && !m
      };
    }).filter((d) => !d.missing);
  }
}

/** Look up a surfaces.table row with realism's rule: null/unknown surface -> surface_default. */
export function surfaceRow(P, osmSurface) {
  const tab = P.node('surfaces.table') || {};
  const key = osmSurface && tab[osmSurface] ? osmSurface : (P.get('surfaces.surface_default', 'sett'));
  const row = tab[key] || {};
  const v = (k, d) => (row[k] && isFinite(row[k].value) ? row[k].value : d);
  return { key, crr: v('crr', 0.025), mu_dry: v('mu_dry', 0.6), mu_wet: v('mu_wet', 0.35), slip_long: v('slip_long', 0.015), slip_yaw: v('slip_yaw', 0.05) };
}

/** Active weather preset values as plain numbers/booleans (weather effects live only here, per realism). */
export function weatherPreset(P, id) {
  const pres = P.node('weather.presets') || {};
  const key = id && pres[id] ? id : (P.get('weather.default_preset', 'sunny'));
  const p = pres[key] || {};
  const v = (k, d) => (p[k] && typeof p[k] === 'object' && 'value' in p[k] ? p[k].value : d);
  return {
    id: key,
    shadow_hardness: v('shadow_hardness', 1), surface_wet: !!v('surface_wet', false),
    lidar_in_direct_sun: !!v('lidar_in_direct_sun', true), lidar_spurious_returns_per_scan: v('lidar_spurious_returns_per_scan', 0),
    camera_contrast_factor: v('camera_contrast_factor', 1), camera_wet_factor: v('camera_wet_factor', 1),
    lens_drop_prob_per_min: v('lens_drop_prob_per_min', 0), sonar_dropout_prob: v('sonar_dropout_prob', 0),
    gnss_sigma_factor: v('gnss_sigma_factor', 1), wet_slip_factor: v('wet_slip_factor', 1),
    glare_rule_active: !!v('glare_rule_active', true), air_temp_C: v('air_temp_C', 20)
  };
}

/** Race flag "hava" (Turkish) -> realism preset id. */
export const HAVA = { gunesli: 'sunny', bulutlu: 'overcast', yagmur: 'rain', alcak_gunes: 'low_sun' };
