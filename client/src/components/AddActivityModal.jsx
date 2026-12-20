// Les zones sont construites à la volée : leurs battements dépendent de l'âge et de la FC de repos
// de l'utilisateur, donc elles ne peuvent pas être une constante du module.
function zoneOptions(age, restingHr) {
  const maxHr = maxHrFromAge(age);
  return ZONES.map((z) => {
    const hr = zoneHrRange(z.zone, maxHr, restingHr);
    return { value: z.zone, label: hr ? `Zone ${z.zone} · ${hr.from}-${hr.to} bpm` : `Zone ${z.zone}` };
  });
}

// Une ligne de cardio réglée par zone. L'elliptique y ajoute les watts, que sa console affiche ;
// le tapis de course n'a que la zone — sa vitesse ne dit pas l'effort, la montre si.
function zoneChoice(at, { watts = false } = {}) {
  return {
    type: at.type,
    minutes: 30,
    zone: DEFAULT_ZONE,
    ...(watts ? { watts: 0 } : {}),
    settings: [
      { field: 'zone', options: zoneOptions(at?.age, at?.resting_hr) },
      ...(watts
        ? [
            {
              field: 'watts',
              options: [
                { value: 0, labelKey: 'activityLog.wattsNone' },
                ...ELLIPTICAL_WATTS.map((w) => ({ value: w, label: `${w} W` })),
              ],
            },
          ]
        : []),
    ],
  };
}

import { useState, useMemo, useEffect } from 'react';
import { api } from '../api';
import Icon from './Icon';
import WorkoutTemplateEditor from './WorkoutTemplateEditor';
import ExerciseMoveBox, { moveItem } from './ExerciseMoveBox';
import ExercisePicker from './ExercisePicker';
import MuscleGroupPicker from './MuscleGroupPicker';
import { useLanguage } from '../i18n/LanguageContext';
import { iconForType } from '../data/activityIcons';
import { matchesSearch } from '../data/searchText';
import { ELLIPTICAL_WATTS, ellipticalKcal } from '../data/elliptical';
import { ZONES, DEFAULT_ZONE, maxHrFromAge, zoneHrRange, zoneKcal, zoneIsPersonal, vo2maxFor } from '../data/zones';
import {
  TREADMILL_SPEEDS,
  TREADMILL_GRADES,
  DEFAULT_SPEED,
  DEFAULT_GRADE,
  treadmillKcal,
  treadmillLabel,
} from '../data/treadmill';
import { INTERVAL_PROTOCOLS, localized, protocolById, protocolMinutes, protocolKcal } from '../data/intervalProtocols';

// Les trois distances d'un entraînement Hyrox — le reste se règle au pas de 50 m.
const DISTANCE_PRESETS = [250, 500, 1000];

// Le tapis remplace huit types d'activité : quatre vitesses de walking pad et quatre
// inclinaisons, qui ne couvraient aucune combinaison des deux. Une ligne, deux réglages, et une
// équation qui vaut pour tout le domaine (voir data/treadmill.js).
const TREADMILL_TYPE = 'marche_tapis';
const TREADMILL_REPLACES = new Set([
  'marche_tapis',
  'walking_pad_1_5',
  'walking_pad_2',
  'walking_pad_2_5',
  'walking_pad_3',
  'marche_tapis_incline_6',
  'marche_tapis_incline_8',
  'marche_tapis_incline_10',
  'marche_tapis_incline_12',
]);

// Le réglage de la dernière séance se relit dans son nom — c'est déjà là qu'il est écrit, et ça
// évite une colonne de plus pour une information qui n'a de sens que pour cette ligne.
function lastTreadmillSettings(label) {
  const m = /^([\d,.]+)\s*km\/h\s*·\s*(\d+)\s*%/.exec(label || '');
  if (!m) return { speed: DEFAULT_SPEED, grade: DEFAULT_GRADE };
  return { speed: Number(m[1].replace(',', '.')), grade: Number(m[2]) };
}

// L'elliptique se règle comme le tapis, à ceci près qu'aucune équation validée ne le couvre : on
// l'estime par la zone d'intensité — calculée sur la VO2max relevée, affichée en battements (voir
// data/zones.js) — ou par les watts quand la machine les affiche, auquel cas ils l'emportent.
const ELLIPTICAL_TYPE = 'velo_elliptique';
// La course sur tapis se règle de la même façon, par zone plutôt que par distance : c'est la zone
// que la montre affiche pendant l'effort, pas les mètres parcourus.
const RUN_TREADMILL_TYPE = 'course_tapis';
// L'air bike, le vélo de salle et le rameur aussi : ce sont des stations Hyrox, réglées là en
// mètres, mais une séance de cardio sur ces machines se vit en zone, comme l'elliptique.
const ZONE_TYPES = [ELLIPTICAL_TYPE, RUN_TREADMILL_TYPE, 'assault_bike', 'velo_appartement', 'rameur'];

// Le dernier réglage se relit dans le nom de la séance : « 150 W » ou « Zone 2 ». Les deux sont
// des étiquettes stables, indépendantes de la langue de l'app au moment où elles ont été écrites.
function lastZoneSettings(label) {
  const text = (label || '').trim();
  const watts = /^(\d+)\s*W$/.exec(text);
  if (watts) return { watts: Number(watts[1]) };
  const zone = /^Zone\s*(\d)$/.exec(text);
  return zone ? { zone: Number(zone[1]) } : {};
}

const TREADMILL_CHOICE = {
  type: TREADMILL_TYPE,
  minutes: 30,
  settings: [
    { field: 'speed', options: TREADMILL_SPEEDS.map((v) => ({ value: v, label: `${String(v).replace('.', ',')} km/h` })) },
    { field: 'grade', options: TREADMILL_GRADES.map((v) => ({ value: v, label: `${v} %` })) },
  ],
};

// Les durées se règlent par tranches de cinq minutes.
const MINUTES_STEP = 5;


// En course, pas d'échelle de calories : elle se règle sur l'écran d'une machine, qu'une sortie
// en extérieur n'a pas.
const RUN_PROTOCOLS = INTERVAL_PROTOCOLS.filter((p) => p.id !== 'cal_ladder');

// Les huit stations d'une course Hyrox, dans l'ordre où on les enchaîne, avec la distance
// officielle pré-remplie — c'est la valeur qu'on veut neuf fois sur dix, et elle reste réglable.
// Les wall balls se comptent en répétitions : faute d'unité pour ça, elles sont en minutes.
const HYROX_STATIONS = [
  // La séance complète : une course officielle ou un entraînement Hyrox entier, saisi en durée.
  // Ce n'est pas une station, mais c'est ici qu'on la cherche — pas dans le cardio.
  { type: 'hyrox', minutes: 60 },
  { type: 'ski_erg', distance: 1000, protocols: INTERVAL_PROTOCOLS },
  { type: 'traineau_poussee', distance: 50 },
  { type: 'traineau_traction', distance: 50 },
  { type: 'burpees_broad_jump', distance: 80 },
  { type: 'rameur', distance: 1000, protocols: INTERVAL_PROTOCOLS },
  // Pas des stations de la course officielle, mais de l'entraînement Hyrox : autant les avoir
  // ici plutôt que de forcer un détour par l'onglet Cardio au milieu d'une séance.
  { type: 'assault_bike', distance: 1000, protocols: INTERVAL_PROTOCOLS },
  { type: 'velo_appartement', distance: 1000, protocols: INTERVAL_PROTOCOLS },
  { type: 'farmers_carry', distance: 200 },
  { type: 'fentes_sandbag', distance: 100 },
  { type: 'wall_balls', minutes: 5 },
  // La course qui relie les stations : 8 × 1 km sur une vraie course.
  { type: 'course_a_pied', distance: 1000, protocols: RUN_PROTOCOLS },
];

// Les types que l'onglet Hyrox couvre déjà, dérivés de sa propre liste : ajouter une station
// demain la retire du cardio sans qu'on ait à y penser. La séance Hyrox complète, elle, n'est pas
// une station — elle se saisit en durée, donc elle reste dans le cardio.
const HYROX_STATION_TYPES = new Set(HYROX_STATIONS.map((s) => s.type));

const FORCE_TYPES = new Set(['force']);

// A per-set target row is edited as { value: '5-9' | '8-12' | '10-15' | '15-20' | 'Max', dir:
// 'up' | 'down' | null } (a fixed choice instead of free text, so every template stays
// consistent/parseable) and flattened to a single string like "5-9↑" only at save time.
const SET_TARGET_OPTIONS = ['5-9', '8-12', '10-15', '15-20', 'Max'];
function serializeSetTarget(row) {
  if (!row.value) return '';
  return row.dir === 'up' ? `${row.value}↑` : row.dir === 'down' ? `${row.value}↓` : row.value;
}


/**
 * Une ligne à cocher, avec sa quantité réglable à droite.
 *
 * Le même composant sert aux stations Hyrox et aux activités de cardio : dans les deux cas on
 * compose une séance en cochant des lignes et en réglant combien de chacune. Seuls les protocoles
 * d'intervalles sont propres aux stations, et ils n'apparaissent que si la ligne en propose.
 */
function PickRow({ choice, at, picked, kcal, onToggle, onAdjust, onProtocol, onSetting, t, lang }) {
  if (!at) return null;
  return (
    <div className={picked ? 'activites-row clickable pick-row picked' : 'activites-row clickable pick-row'}>
      <button type="button" className="pick-row-main" onClick={() => onToggle(choice)}>
        <span className={picked ? 'supplement-tag-check done' : 'supplement-tag-check'}>
          {picked && <Icon name="check" size={12} color="var(--text-on-accent)" />}
        </span>
        <span className="activites-row-icon">
          <Icon name={iconForType(choice.type)} size={19} />
        </span>
        <span className="meal-card-body">
          <span className="meal-card-title">{t(`activityType.${choice.type}`)}</span>
          {/* Une fois cochée, la ligne ne redit plus la quantité ici : elle est en gros à droite,
              entre les boutons qui la règlent. Décochée, elle annonce ce que coûterait le choix
              par défaut — de quoi comparer avant de cocher. */}
          <span className="meal-card-kcal">
            {picked
              ? `${kcal(at, picked)} kcal`
              : choice.distance != null
              ? `${choice.distance} m · ${kcal(at, { distance: choice.distance })} kcal`
              : `${choice.minutes} min · ${kcal(at, { minutes: choice.minutes })} kcal`}
          </span>
        </span>
      </button>
      {picked && (
        <span className="pick-row-steppers">
          <button type="button" className="weight-minus-btn" onClick={() => onAdjust(choice, -1)}>
            <Icon name="minus" size={16} />
          </button>
          <span className="pick-row-value">
            <b>{picked.distance != null ? picked.distance : picked.minutes}</b>
            <span>{picked.distance != null ? 'm' : 'min'}</span>
          </span>
          <button type="button" className="weight-plus-btn" onClick={() => onAdjust(choice, 1)}>
            <Icon name="plus" size={16} />
          </button>
        </span>
      )}
      {/* Les réglages de la ligne — vitesse et inclinaison du tapis — apparaissent une fois
          cochée : avant, ils n'auraient rien à régler. Des listes déroulantes plutôt que des
          pastilles : dix vitesses et sept pentes ne tiennent pas sur la largeur d'un téléphone,
          et le sélecteur natif s'ouvre en roue sur iPhone, ce qui se règle au pouce. */}
      {picked && choice.settings && (
        <div className="pick-row-selects">
          {choice.settings.map((row) => (
            <label className="pick-row-select" key={row.field}>
              <span>{t(`activityLog.${row.field}`)}</span>
              <select
                value={picked[row.field]}
                onChange={(e) => onSetting(choice, row.field, Number(e.target.value))}
              >
                {row.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label || t(o.labelKey)}
                  </option>
                ))}
              </select>
            </label>
          ))}
          {choice.hint && <span className="pick-row-hint">{choice.hint}</span>}
        </div>
      )}
      {picked && choice.protocols && (
        <div className="hyrox-protocols">
          <button
            type="button"
            className={!picked.protocol ? 'hyrox-protocol active' : 'hyrox-protocol'}
            onClick={() => onProtocol(choice, null)}
          >
            <span className="hyrox-protocol-top">
              <b>{t('activityLog.protocolDistance')}</b>
            </span>
          </button>
          {/* Chaque format porte ce qu'il développe : c'est l'information qui fait choisir, et
              elle doit donc se lire avant la sélection, pas après. */}
          {choice.protocols.map((protocol) => (
            <button
              type="button"
              key={protocol.id}
              className={picked.protocol === protocol.id ? 'hyrox-protocol active' : 'hyrox-protocol'}
              onClick={() => onProtocol(choice, protocol)}
            >
              <span className="hyrox-protocol-top">
                <b>{protocol.label}</b>
                <span className="hyrox-protocol-goal">{localized(protocol.goal, lang)}</span>
                <span className="hyrox-protocol-minutes">{protocolMinutes(protocol)} min</span>
              </span>
              <span className="hyrox-protocol-detail">{localized(protocol.detail, lang)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function AddActivityModal({ activityTypes, date, onClose, onAdded }) {
  const { t, lang } = useLanguage();
  const [kind, setKind] = useState('cardio');
  const [selectedType, setSelectedType] = useState(null);
  const [label, setLabel] = useState('');
  const [duration, setDuration] = useState(30);
  // Distance-measured types (the Hyrox stations) are entered in metres; the duration below
  // follows from the type's pace, and stays adjustable because the pace is a default, not a fact.
  const [distance, setDistance] = useState(1000);
  // Onglet Hyrox : chaque station cochée garde sa propre distance, d'où une map plutôt qu'un
  // simple ensemble — c'est ce qui permet de construire la séance avant de la lancer.
  const [stations, setStations] = useState({});
  const [saving, setSaving] = useState(false);
  const [templates, setTemplates] = useState([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState(null);
  const [editingTemplate, setEditingTemplate] = useState(null);
  const [showTemplatePicker, setShowTemplatePicker] = useState(false);
  const [manualExercises, setManualExercises] = useState([]);
  const [showExercisePicker, setShowExercisePicker] = useState(false);
  const [showCustomExerciseForm, setShowCustomExerciseForm] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customMuscleGroup, setCustomMuscleGroup] = useState('');
  const [customSets, setCustomSets] = useState(4);
  const [customReps, setCustomReps] = useState(10);
  const [customWeight, setCustomWeight] = useState('');
  const [customSetTargets, setCustomSetTargets] = useState([]);
  const [showMuscleGroupPicker, setShowMuscleGroupPicker] = useState(false);

  useEffect(() => {
    if (kind === 'force') {
      setSelectedType('force');
      api.getWorkoutTemplates().then(setTemplates);
    }
  }, [kind]);

  const filtered = useMemo(
    () =>
      activityTypes.filter((at) => {
        const isForce = FORCE_TYPES.has(at.type);
        if (kind === 'force' && !isForce) return false;
        if (kind === 'cardio' && isForce) return false;
        // Les stations Hyrox ne s'affichent plus ici : l'autre onglet les saisit en mètres et
        // leur propose les protocoles d'intervalles, donc les garder en double n'offrait que la
        // version la plus pauvre des deux.
        if (kind === 'cardio' && HYROX_STATION_TYPES.has(at.type)) return false;
        if (kind === 'hyrox') return false; // l'onglet Hyrox a sa propre liste, pas celle-ci
        return true;
      }),
    [activityTypes, kind]
  );

  // "Force" only ever has a single option ("Entraînement de force"), so requiring a tap on it
  // before the sole button unlocks is easy to miss — auto-select whenever a filter narrows to
  // exactly one match instead of leaving the submit button silently disabled.
  useEffect(() => {
    if (kind === 'force' && filtered.length === 1 && selectedType !== filtered[0].type) {
      setSelectedType(filtered[0].type);
    }
  }, [filtered, kind]);

  const [cardioSearch, setCardioSearch] = useState('');
  const cardioList = useMemo(() => {
    // Recherche insensible aux accents : « randonnee » doit trouver « Randonnée ».
    const list = !cardioSearch.trim()
      ? filtered
      : filtered.filter((at) => matchesSearch(t(`activityType.${at.type}`), cardioSearch));
    // Une demi-heure comme point de départ : c'est la séance de cardio la plus ordinaire, et le
    // stepper est là pour les autres. Les types qui se comptent en mètres gardent leur unité.
    // La dernière valeur saisie pour ce type fait la valeur par défaut : c'est presque toujours
    // celle qu'on veut à nouveau. Une demi-heure ne sert plus que la première fois.
    const treadmill = activityTypes.find((at) => at.type === TREADMILL_TYPE);
    const choices = list
      .filter((at) => !TREADMILL_REPLACES.has(at.type) && !ZONE_TYPES.includes(at.type))
      .map((at) =>
        at.unit === 'meters' && at.sec_per_100m > 0
          ? { type: at.type, distance: at.last_distance_m || 1000 }
          : { type: at.type, minutes: at.last_duration_minutes || 30 }
      );
    // Le tapis en tête, et seulement si la recherche le concerne : c'est une ligne à part, pas un
    // type parmi les autres.
    const matchesTreadmill =
      !cardioSearch.trim() || matchesSearch(t(`activityType.${TREADMILL_TYPE}`), cardioSearch);
    const head = [];
    if (treadmill && matchesTreadmill) {
      head.push({
        ...TREADMILL_CHOICE,
        minutes: treadmill.last_duration_minutes || TREADMILL_CHOICE.minutes,
        ...lastTreadmillSettings(treadmill.last_label),
      });
    }
    for (const type of ZONE_TYPES) {
      const at = activityTypes.find((a) => a.type === type);
      if (!at || (cardioSearch.trim() && !matchesSearch(t(`activityType.${type}`), cardioSearch))) continue;
      const base = zoneChoice(at, { watts: type === ELLIPTICAL_TYPE });
      // Dire sur quoi la zone est calculée : sur la VO2max relevée, ou faute de mesure sur une
      // moyenne de population. La différence est grande, et elle se corrige en une saisie.
      base.hint = zoneIsPersonal(at.vo2max, at.weight_kg)
        ? t('activityLog.zoneFromVo2max').replace('{value}', at.vo2max)
        : t('activityLog.zoneNoVo2max');
      // La dernière séance ne sert de point de départ que si elle était réglée en zone : un
      // 1000 m de rameur en Hyrox ne dit rien de la durée d'une séance de cardio.
      const last = lastZoneSettings(at.last_label);
      const fromZone = last.zone != null || last.watts != null;
      head.push({
        ...base,
        minutes: (fromZone && at.last_duration_minutes) || base.minutes,
        ...last,
      });
    }
    return [...head, ...choices];
  }, [filtered, cardioSearch, t, activityTypes]);

  // Les stations partent de leur distance officielle, sauf si une distance a déjà été saisie pour
  // cette station — auquel cas c'est celle-là qui est proposée, y compris sur la ligne décochée,
  // pour que ce qu'on lit avant de cocher soit ce qu'on obtient en cochant.
  const hyroxChoices = useMemo(
    () =>
      HYROX_STATIONS.map((station) => {
        const at = activityTypes.find((a) => a.type === station.type);
        if (station.distance != null) {
          return { ...station, distance: at?.last_distance_m || station.distance };
        }
        return { ...station, minutes: at?.last_duration_minutes || station.minutes };
      }),
    [activityTypes]
  );

  const pickedCount = Object.keys(stations).length;
  // Rien de coché, ou rien de choisi pour la force : dans les deux cas il n'y a rien à
  // enregistrer, et le bouton doit le dire de la même façon.
  const nothingPicked = kind === 'force' ? !selectedType : pickedCount === 0;

  // Changer d'onglet vide la composition en cours : une séance Hyrox et une séance de cardio ne
  // se mélangent pas, et retrouver des lignes cochées venues de l'autre onglet serait un piège.
  useEffect(() => {
    setStations({});
  }, [kind]);

  const selected = activityTypes.find((at) => at.type === selectedType);
  const byDistance = selected?.unit === 'meters' && selected?.sec_per_100m > 0;
  // Recomputed on every change of type or distance, then left alone: the stepper below writes
  // straight into `duration`, so a measured time survives until the distance changes again.
  useEffect(() => {
    if (!byDistance) return;
    setDuration(Math.max(1, Math.round(((distance / 100) * selected.sec_per_100m) / 60)));
  }, [byDistance, distance, selected]);

  const estimatedKcal = selected ? Math.round(selected.net_kcal_per_hour * (duration / 60)) : null;

  const hyroxTotals = useMemo(() => {
    let kcal = 0;
    let minutes = 0;
    for (const [type, picked] of Object.entries(stations)) {
      const at = activityTypes.find((a) => a.type === type);
      if (!at) continue;
      const m =
        picked.distance != null && at.sec_per_100m ? ((picked.distance / 100) * at.sec_per_100m) / 60 : picked.minutes || 0;
      minutes += m;
      // Le total passe par stationKcal pour ne pas refaire le calcul à sa façon : le récapitulatif
      // doit donner la somme de ce qui est affiché ligne par ligne, pas un nombre voisin.
      kcal += stationKcal(at, picked);
    }
    return { kcal: Math.round(kcal), minutes: Math.round(minutes) };
  }, [stations, activityTypes]);
  const selectedTemplate = templates.find((tpl) => tpl.id === selectedTemplateId);


  function pickTemplate(tpl) {
    setSelectedTemplateId((id) => (id === tpl.id ? null : tpl.id));
    if (!label.trim()) setLabel(tpl.name);
  }

  function addCustomExercise() {
    if (!customName.trim()) return;
    const cleanTargets = customSetTargets.map(serializeSetTarget).filter(Boolean);
    setManualExercises((list) => [
      ...list,
      {
        name: customName.trim(),
        muscle_group: customMuscleGroup.trim() || null,
        sets: cleanTargets.length > 0 ? cleanTargets.length : Number(customSets) || 3,
        reps: Number(customReps) || 10,
        weight_kg: customWeight === '' ? null : Number(customWeight),
        set_targets: cleanTargets.length > 0 ? cleanTargets : null,
      },
    ]);
    setCustomName('');
    setCustomMuscleGroup('');
    setCustomSets(4);
    setCustomReps(10);
    setCustomWeight('');
    setCustomSetTargets([]);
    setShowCustomExerciseForm(false);
  }

  function removeManualExercise(index) {
    setManualExercises((list) => list.filter((_, i) => i !== index));
  }

  // Un pas qui a du sens pour ce qu'il règle : 50 m sur une station, 250 m sur une machine
  // longue, une minute sur ce qui se compte en minutes. Le pas suit la valeur affichée, pas la
  // station : l'assault bike se règle en mètres en mode distance et en minutes en mode protocole,
  // et lui appliquer son pas de 250 sur des minutes ajouterait quatre heures d'un coup.
  // Le pas d'un réglage : assez grand pour atteindre une valeur courante en quelques appuis.
  // Une minute par appui en demandait quarante pour passer une séance à 45 minutes.
  // Un protocole fait exception : sa durée est déduite de son déroulé, on l'ajuste à la marge.
  function stationStep(station, picked) {
    if (!picked) return MINUTES_STEP;
    if (picked.distance != null) return picked.distance >= 1000 ? 250 : 50;
    return picked.protocol ? 1 : MINUTES_STEP;
  }

  function stationKcal(at, picked) {
    // Un protocole d'intervalles se facture sur son mélange effort/récupération, pas sur sa durée
    // au tarif d'un effort continu : c'est le même nombre que celui qui sera enregistré.
    if (picked.zone != null || picked.watts) {
      // Les watts sont une mesure, la zone une observation : quand les deux sont là, les watts
      // l'emportent.
      if (picked.watts) {
        return ellipticalKcal({
          watts: picked.watts,
          weightKg: at.weight_kg,
          restingKcalPerHour: at.resting_kcal_per_hour,
          minutes: picked.minutes,
        });
      }
      return zoneKcal({
        zone: picked.zone,
        vo2max: vo2maxFor(at.type, at.vo2max),
        weightKg: at.weight_kg,
        restingKcalPerHour: at.resting_kcal_per_hour,
        restingHr: at.resting_hr,
        minutes: picked.minutes,
      });
    }
    if (picked.speed != null) {
      return treadmillKcal(picked.speed, picked.grade, at.resting_kcal_per_hour, picked.minutes);
    }
    const protocol = picked.protocol ? protocolById(picked.protocol) : null;
    if (protocol) {
      return protocolKcal(protocol, at.kcal_per_hour, {
        minutes: picked.minutes,
        restingKcalPerHour: at.resting_kcal_per_hour,
      });
    }
    const minutes =
      picked.distance != null && at.sec_per_100m ? ((picked.distance / 100) * at.sec_per_100m) / 60 : picked.minutes || 0;
    return Math.round(at.net_kcal_per_hour * (minutes / 60));
  }

  function toggleStation(station) {
    setStations((prev) => {
      const next = { ...prev };
      if (next[station.type]) delete next[station.type];
      else if (station.settings) {
        next[station.type] = { minutes: station.minutes };
        for (const row of station.settings) next[station.type][row.field] = station[row.field] ?? row.options[0].value;
      }
      else next[station.type] = station.distance != null ? { distance: station.distance } : { minutes: station.minutes };
      return next;
    });
  }

  // Passer d'un protocole à l'autre, ou revenir à la distance. Le nom du protocole devient le
  // libellé de l'activité : « Quick Death · 10 min » dit ce qui a été fait, là où « Assault bike »
  // ne distingue pas une sortie tranquille d'une séance d'intervalles.
  function selectProtocol(station, protocol) {
    setStations((prev) => ({
      ...prev,
      [station.type]: protocol
        ? { minutes: protocolMinutes(protocol), label: protocol.label, protocol: protocol.id }
        : { distance: station.distance },
    }));
  }

  function selectSetting(station, field, value) {
    setStations((prev) => (prev[station.type] ? { ...prev, [station.type]: { ...prev[station.type], [field]: value } } : prev));
  }

  function adjustStation(station, sign) {
    setStations((prev) => {
      const picked = prev[station.type];
      if (!picked) return prev;
      const step = stationStep(station, picked);
      const next = { ...prev };
      next[station.type] =
        picked.distance != null
          ? { ...picked, distance: Math.max(step, picked.distance + sign * step) }
          // Le nom et le détail du protocole survivent à un ajustement de sa durée : allonger
          // « Quick Death » d'une minute n'en fait pas une sortie anonyme.
          : { ...picked, minutes: Math.max(step, picked.minutes + sign * step) };
      return next;
    });
  }

  async function handleSubmit() {
    if (saving) return;

    // Une séance composée est enregistrée ligne par ligne, une activité chacune : c'est ce qui
    // leur garde leurs mètres, leur allure et leurs kcal propres, et ce qui permet de revenir en
    // modifier une seule après coup. Le total du jour les additionne de lui-même.
    if (kind === 'hyrox' || kind === 'cardio') {
      const picked = Object.entries(stations);
      if (picked.length === 0) return;
      setSaving(true);
      try {
        for (const [type, value] of picked) {
          await api.addActivity({
            date,
            type,
            ...(value.distance != null ? { distance_m: value.distance } : { duration_minutes: value.minutes }),
            // Le réglage du tapis devient le nom de la séance : c'est ce qui distingue une séance
            // de tapis d'une autre, et c'est aussi ce qui le rend relisible la prochaine fois.
            ...(value.speed != null ? { label: treadmillLabel(value.speed, value.grade) } : {}),
            ...(value.zone != null || value.watts
              ? { label: value.watts ? `${value.watts} W` : `Zone ${value.zone}` }
              : {}),
            ...(value.label ? { label: value.label } : {}),
            ...(value.protocol ? { protocol: value.protocol } : {}),
            // Les kcal d'un protocole sont envoyées explicitement : le serveur ne connaît pas les
            // protocoles, il ne saurait qu'appliquer le tarif plat à la durée totale.
            ...(value.protocol || value.speed != null || value.zone != null || value.watts
              ? { kcal: stationKcal(activityTypes.find((a) => a.type === type), value) }
              : {}),
          });
        }
        onAdded();
      } finally {
        setSaving(false);
      }
      return;
    }

    if (!selectedType) return;
    setSaving(true);
    try {
      const created = await api.addActivity({
        date,
        type: selectedType,
        duration_minutes: duration,
        distance_m: byDistance ? distance : null,
        kcal: estimatedKcal,
        label: label.trim() || undefined,
        // Les changements d'exercices faits ensuite dans la séance sont recopiés dans cet entraînement.
        template_id: selectedTemplate?.id,
        // Une séance de force faite sans entraînement enregistré en devient un.
        save_as_template: kind === 'force' && !selectedTemplate,
      });
      const exercisesToAdd = [...(selectedTemplate?.exercises || []), ...manualExercises];
      if (exercisesToAdd.length > 0) await api.addActivityExercisesBulk(created.id, exercisesToAdd);
      onAdded();
    } finally {
      setSaving(false);
    }
  }


  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="meal-detail-header" style={{ marginBottom: 4 }}>
          <button type="button" className="meal-detail-back-btn" onClick={onClose} aria-label={t('meal.close')}>
            <Icon name="x" size={20} />
          </button>
          <div className="meal-detail-heading">
            <div className="day-nav-subtitle">{t('nav.activities')}</div>
            <div className="meal-detail-title" style={{ fontSize: 21 }}>{t('activityLog.addActivity')}</div>
          </div>
        </div>

        <h4 className="section-label" style={{ marginTop: 0 }}>{t('activityLog.sessionType')}</h4>
        <div className="type-list-row">
          <button type="button" className={kind === 'force' ? 'type-pill active' : 'type-pill'} onClick={() => setKind('force')}>
            {t('activityLog.kindForce')}
          </button>
          <button type="button" className={kind === 'cardio' ? 'type-pill active' : 'type-pill'} onClick={() => setKind('cardio')}>
            {t('activityLog.kindCardio')}
          </button>
          <button type="button" className={kind === 'hyrox' ? 'type-pill active' : 'type-pill'} onClick={() => setKind('hyrox')}>
            {t('activityLog.kindHyrox')}
          </button>
        </div>

        {kind === 'hyrox' && (
          <>
            <p className="hint" style={{ marginTop: 0 }}>{t('activityLog.hyroxIntro')}</p>
            {hyroxChoices.map((choice) => (
              <PickRow
                key={choice.type}
                choice={choice}
                at={activityTypes.find((a) => a.type === choice.type)}
                picked={stations[choice.type]}
                kcal={stationKcal}
                onToggle={toggleStation}
                onAdjust={adjustStation}
                onProtocol={selectProtocol}
                onSetting={selectSetting}
                t={t}
                lang={lang}
              />
            ))}
          </>
        )}

        {kind === 'cardio' && (
          <>
            {/* Des lignes à cocher comme l'onglet Hyrox, et pour la même raison : une séance de
                cardio est rarement un seul exercice. On en coche plusieurs, chacune avec sa
                durée, et chacune est enregistrée comme sa propre activité. */}
            <div className="search-input-row" style={{ marginTop: 4 }}>
              <Icon name="search" size={18} color="var(--text-muted)" />
              <input
                type="text"
                className="search-input"
                placeholder={t('activityLog.searchActivity')}
                value={cardioSearch}
                onChange={(e) => setCardioSearch(e.target.value)}
              />
            </div>

            {cardioList.length === 0 && <p className="hint">{t('activityLog.noMatch')}</p>}

            {cardioList.map((choice) => (
              <PickRow
                key={choice.type}
                choice={choice}
                at={activityTypes.find((a) => a.type === choice.type)}
                picked={stations[choice.type]}
                kcal={stationKcal}
                onToggle={toggleStation}
                onAdjust={adjustStation}
                onProtocol={selectProtocol}
                onSetting={selectSetting}
                t={t}
                lang={lang}
              />
            ))}
          </>
        )}

        {/* Le récapitulatif des deux onglets qui composent : ce qu'on s'apprête à enregistrer,
            additionné, avant d'appuyer. */}
        {(kind === 'hyrox' || kind === 'cardio') && pickedCount > 0 && (
          <div className="card" style={{ marginTop: 12 }}>
            <div className="row">
              <span className="name">{t('activityLog.hyroxTotal').replace('{count}', pickedCount)}</span>
              <b className="activites-row-kcal">{hyroxTotals.kcal} kcal</b>
            </div>
            <div className="row" style={{ borderBottom: 0 }}>
              <span className="name hint" style={{ padding: 0 }}>{t('activityLog.estimatedTime')}</span>
              <b>{hyroxTotals.minutes} min</b>
            </div>
          </div>
        )}

        {kind === 'force' && (
          <>
            <button
              type="button"
              className="recurring-feature-row"
              style={{ justifyContent: 'center', width: '100%', marginTop: 14, font: 'inherit', cursor: 'pointer' }}
              onClick={() => setShowTemplatePicker((v) => !v)}
            >
              <Icon name="bookmark" size={18} color="var(--acc)" />
              <span className="recurring-feature-title" style={{ color: 'var(--acc)' }}>
                {t('activityLog.selectSavedWorkout')}
              </span>
            </button>

            {showTemplatePicker && (
              <>
                <h4 className="section-label">{t('activityLog.savedWorkouts')}</h4>
                {templates.length === 0 ? (
                  <p className="hint">{t('activityLog.noSavedWorkouts')}</p>
                ) : (
                  <div className="entry-list" style={{ maxHeight: 320, overflowY: 'auto' }}>
                    {templates.map((tpl) => {
                  const isSelected = selectedTemplateId === tpl.id;
                  const muscleGroups = [...new Set(tpl.exercises.map((e) => e.muscle_group).filter(Boolean))];
                  return (
                    <div
                      key={tpl.id}
                      className={isSelected ? 'entry-card activity-session-exercise current' : 'entry-card'}
                      style={{ flexWrap: 'wrap', alignItems: muscleGroups.length > 0 ? 'flex-start' : 'center' }}
                      onClick={() => pickTemplate(tpl)}
                    >
                      <span className="meal-icon-box">
                        <Icon name="dumbbell" size={19} />
                      </span>
                      <div className="entry-card-body" style={{ cursor: 'pointer' }}>
                        <div className="entry-card-name">{tpl.name}</div>
                        <div className="entry-card-sub">
                          {tpl.exercises.length} {t('activityLog.exercises')}
                        </div>
                        {muscleGroups.length > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                            {muscleGroups.map((g) => (
                              <span key={g} className="filter-pill" style={{ cursor: 'default', padding: '5px 11px', fontSize: 12 }}>
                                {g}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="entry-icon-btn"
                        style={{ flex: 'none' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingTemplate(tpl);
                        }}
                        aria-label={t('activityLog.editTemplate')}
                      >
                        <Icon name="pencil" size={15} />
                      </button>
                      {isSelected && <Icon name="circle-check-big" size={20} color="var(--acc)" />}
                    </div>
                  );
                })}
              </div>
            )}
            {selectedTemplateId && (
              <p className="hint">{t('activityLog.savedWorkoutHint')}</p>
            )}
              </>
            )}

            <h4 className="section-label">{t('activityLog.workoutName')}</h4>
            <div className="search-input-row">
              <Icon name="pencil" size={18} color="var(--text-muted)" />
              <input
                type="text"
                className="search-input"
                placeholder={t('activityLog.workoutNamePlaceholder')}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            <h4 className="section-label">{t('activityLog.exercises')}</h4>
            {manualExercises.length > 0 && (
              <div className="entry-list">
                {manualExercises.map((ex, i) => (
                  <div className="entry-card" key={i}>
                    <ExerciseMoveBox
                      index={i}
                      count={manualExercises.length}
                      onMove={(from, to) => setManualExercises((list) => moveItem(list, from, to))}
                    />
                    <div className="entry-card-body" style={{ cursor: 'default' }}>
                      {ex.muscle_group && <div className="entry-card-sub" style={{ marginTop: 0, marginBottom: 2 }}>{ex.muscle_group}</div>}
                      <div className="entry-card-name">{ex.name}</div>
                      <div className="entry-card-sub">
                        {ex.set_targets && ex.set_targets.length > 0
                          ? ex.set_targets.map((s, si) => `S${si + 1}: ${s}`).join(' · ')
                          : `${ex.sets} ${t('activityLog.setsShort')} × ${ex.reps} ${t('activityLog.repsShort')}`}
                      </div>
                    </div>
                    <button type="button" className="entry-icon-btn entry-delete-btn" onClick={() => removeManualExercise(i)}>
                      <Icon name="trash-2" size={16} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <button
              type="button"
              className="recurring-feature-row"
              style={{ justifyContent: 'center', width: '100%', marginTop: 12, font: 'inherit', cursor: 'pointer' }}
              onClick={() => setShowExercisePicker(true)}
            >
              <Icon name="plus" size={18} color="var(--acc)" />
              <span className="recurring-feature-title" style={{ color: 'var(--acc)' }}>
                {t('activityLog.addExercise')}
              </span>
            </button>
          </>
        )}

        {kind === 'force' && byDistance && (
          <>
            <h4 className="section-label">{t('activityLog.distance')}</h4>
            <div className="type-list-row">
              {DISTANCE_PRESETS.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={distance === m ? 'type-pill active' : 'type-pill'}
                  onClick={() => setDistance(m)}
                >
                  {m} m
                </button>
              ))}
            </div>
            <div className="row" style={{ justifyContent: 'center', gap: 16 }}>
              <button type="button" className="weight-minus-btn" onClick={() => setDistance((d) => Math.max(50, d - 50))}>
                <Icon name="minus" size={18} />
              </button>
              <div style={{ textAlign: 'center', minWidth: 90 }}>
                <span className="weight-value">{distance}</span> <span className="rate">m</span>
              </div>
              <button type="button" className="weight-plus-btn" onClick={() => setDistance((d) => d + 50)}>
                <Icon name="plus" size={18} />
              </button>
            </div>
          </>
        )}

        {/* Durée et kcal d'une sélection unique : la force seule en a besoin, cardio et Hyrox
            règlent chaque ligne chez elle. */}
        {kind === 'force' && (
          <>
            <h4 className="section-label">{byDistance ? t('activityLog.timeForIt') : t('activityLog.estimatedTime')}</h4>
            <div className="row" style={{ justifyContent: 'center', gap: 16 }}>
              <button type="button" className="weight-minus-btn" onClick={() => setDuration((d) => Math.max(MINUTES_STEP, d - MINUTES_STEP))}>
                <Icon name="minus" size={18} />
              </button>
              <div style={{ textAlign: 'center', minWidth: 70 }}>
                <span className="weight-value">{duration}</span> <span className="rate">min</span>
              </div>
              <button type="button" className="weight-plus-btn" onClick={() => setDuration((d) => d + MINUTES_STEP)}>
                <Icon name="plus" size={18} />
              </button>
            </div>
          </>
        )}

        {kind === 'force' && selected && (
          <div className="row" style={{ marginTop: 14 }}>
            <div className="name">
              <span>{t('activityLog.estimatedBurn')}</span>
            </div>
            <div className="field">
              <b className="weight-value" style={{ fontSize: 22 }}>
                {estimatedKcal} kcal
              </b>
            </div>
          </div>
        )}

      </div>
      {nothingPicked && <p className="hint" style={{ textAlign: 'center', margin: '0 16px 8px' }}>{t('activityLog.pickTypeHint')}</p>}
      <button
        type="button"
        className="done-btn done-btn-primary"
        onClick={(e) => {
          e.stopPropagation();
          handleSubmit();
        }}
        disabled={nothingPicked || saving}
      >
        {saving ? t('activityLog.saving') : t('activityLog.addToJournal')}
      </button>

      {editingTemplate && (
        <WorkoutTemplateEditor
          template={editingTemplate}
          onClose={() => setEditingTemplate(null)}
          onSaved={(updated) => {
            setTemplates((list) => list.map((tpl) => (tpl.id === updated.id ? updated : tpl)));
            setEditingTemplate(null);
          }}
          onDeleted={(id) => {
            setTemplates((list) => list.filter((tpl) => tpl.id !== id));
            if (selectedTemplateId === id) setSelectedTemplateId(null);
            setEditingTemplate(null);
          }}
        />
      )}

      {showExercisePicker && (
        <ExercisePicker
          onClose={() => setShowExercisePicker(false)}
          onPick={async (ex) => {
            setManualExercises((list) => [
              ...list,
              { name: ex.name, muscle_group: ex.muscle_group, sets: ex.sets, reps: ex.reps, weight_kg: ex.weight_kg, set_targets: ex.set_targets },
            ]);
          }}
          onCreateNew={() => {
            setShowExercisePicker(false);
            setShowCustomExerciseForm(true);
          }}
        />
      )}

      {showCustomExerciseForm && (
        <div className="modal-overlay" onClick={() => setShowCustomExerciseForm(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="meal-detail-header" style={{ marginBottom: 4 }}>
              <button type="button" className="meal-detail-back-btn" onClick={() => setShowCustomExerciseForm(false)} aria-label={t('meal.close')}>
                <Icon name="x" size={20} />
              </button>
              <div className="meal-detail-heading">
                <div className="meal-detail-title" style={{ fontSize: 21 }}>{t('activityLog.addExercise')}</div>
              </div>
            </div>

            <h4 className="section-label" style={{ marginTop: 0 }}>{t('activityLog.exerciseName')}</h4>
            <div className="search-input-row">
              <input type="text" className="search-input" autoFocus value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder={t('activityLog.exerciseName')} />
            </div>

            <h4 className="section-label">
              {t('activityLog.muscleGroup')} <span style={{ textTransform: 'none', fontWeight: 400 }}>({t('profile.optional')})</span>
            </h4>
            <button type="button" className="filter-pill" style={{ display: 'flex', width: '100%', justifyContent: 'space-between', boxSizing: 'border-box' }} onClick={() => setShowMuscleGroupPicker(true)}>
              <span>{customMuscleGroup || t('activityLog.muscleGroupPicker.none')}</span>
              <Icon name="chevron-right" size={16} color="var(--text-muted)" />
            </button>

            {customSetTargets.length === 0 && (
              <div style={{ display: 'flex', gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <h4 className="section-label">{t('activityLog.sets')}</h4>
                  <div className="search-input-row">
                    <input type="number" min="1" className="search-input" value={customSets} onChange={(e) => setCustomSets(e.target.value)} />
                  </div>
                </div>
                <div style={{ flex: 1 }}>
                  <h4 className="section-label">{t('activityLog.reps')}</h4>
                  <div className="search-input-row">
                    <input type="number" min="1" className="search-input" value={customReps} onChange={(e) => setCustomReps(e.target.value)} />
                  </div>
                </div>
              </div>
            )}

            <h4 className="section-label">
              {t('activityLog.setTargets')} <span style={{ textTransform: 'none', fontWeight: 400 }}>({t('profile.optional')})</span>
            </h4>
            <p className="hint" style={{ padding: '0 0 8px' }}>{t('activityLog.setTargetsHint')}</p>
            {customSetTargets.map((row, i) => (
              <div key={i} style={{ marginBottom: 12 }}>
                <div className="day-nav-subtitle" style={{ marginBottom: 6 }}>
                  S{i + 1}
                </div>
                <div className="type-list-row" style={{ margin: '0 0 6px', flexWrap: 'wrap' }}>
                  {SET_TARGET_OPTIONS.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className={row.value === opt ? 'type-pill active' : 'type-pill'}
                      style={{ flex: '1 1 30%' }}
                      onClick={() =>
                        setCustomSetTargets((rows) => rows.map((r, ri) => (ri === i ? { value: opt, dir: opt === 'Max' ? null : r.dir } : r)))
                      }
                    >
                      {opt}
                    </button>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {row.value !== 'Max' && (
                    <>
                      <button
                        type="button"
                        className="entry-icon-btn"
                        style={row.dir === 'up' ? { background: 'var(--acc)', color: '#fff', borderColor: 'transparent' } : undefined}
                        aria-label="up"
                        onClick={() => setCustomSetTargets((rows) => rows.map((r, ri) => (ri === i ? { ...r, dir: r.dir === 'up' ? null : 'up' } : r)))}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="entry-icon-btn"
                        style={row.dir === 'down' ? { background: 'var(--acc)', color: '#fff', borderColor: 'transparent' } : undefined}
                        aria-label="down"
                        onClick={() => setCustomSetTargets((rows) => rows.map((r, ri) => (ri === i ? { ...r, dir: r.dir === 'down' ? null : 'down' } : r)))}
                      >
                        ↓
                      </button>
                    </>
                  )}
                  <div style={{ flex: 1 }} />
                  <button
                    type="button"
                    className="entry-icon-btn entry-delete-btn"
                    onClick={() => setCustomSetTargets((rows) => rows.filter((_, ri) => ri !== i))}
                  >
                    <Icon name="trash-2" size={16} />
                  </button>
                </div>
              </div>
            ))}
            <button
              type="button"
              className="recurring-feature-row"
              style={{ justifyContent: 'center', width: '100%', marginBottom: 12, font: 'inherit', cursor: 'pointer' }}
              onClick={() => setCustomSetTargets((rows) => [...rows, { value: '5-9', dir: null }])}
            >
              <Icon name="plus" size={16} color="var(--acc)" />
              <span className="recurring-feature-title" style={{ color: 'var(--acc)' }}>
                S{customSetTargets.length + 1}
              </span>
            </button>

            <h4 className="section-label">{t('activityLog.weightKg')}</h4>
            <div className="search-input-row">
              <input type="number" min="0" step="0.5" className="search-input" value={customWeight} onChange={(e) => setCustomWeight(e.target.value)} />
              <span className="unit">kg</span>
            </div>
          </div>
          <button
            type="button"
            className="done-btn done-btn-primary"
            onClick={(e) => {
              e.stopPropagation();
              addCustomExercise();
            }}
            disabled={!customName.trim()}
          >
            {t('activityLog.add')}
          </button>
        </div>
      )}

      {showMuscleGroupPicker && (
        <MuscleGroupPicker
          value={customMuscleGroup}
          onClose={() => setShowMuscleGroupPicker(false)}
          onSelect={(label) => {
            setCustomMuscleGroup(label || '');
            setShowMuscleGroupPicker(false);
          }}
        />
      )}
    </div>
  );
}
