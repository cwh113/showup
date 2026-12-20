/* Shared by Show Up and Baseline: which muscles each Show Up exercise trains.
   1 = main mover, 0.5 = helper. Add new exercises here so both apps pick them up. */
const MUSCLE_GROUPS = [
  { id: 'chest', name: 'Chest', pick: 'Torso & Neck' },
  { id: 'shoulders', name: 'Shoulders', pick: 'Torso & Neck' },
  { id: 'upperback', name: 'Upper back & traps', pick: 'Back & Core' },
  { id: 'lats', name: 'Lats', pick: 'Back & Core' },
  { id: 'biceps', name: 'Biceps', pick: 'Arms, Neck & Calves' },
  { id: 'triceps', name: 'Triceps', pick: 'Arms, Neck & Calves' },
  { id: 'forearms', name: 'Forearms & grip', pick: 'Back & Core' },
  { id: 'abs', name: 'Abs', pick: 'Back & Core' },
  { id: 'obliques', name: 'Obliques', pick: 'Back & Core' },
  { id: 'lowerback', name: 'Lower back', pick: 'Back & Core' },
  { id: 'glutes', name: 'Glutes', pick: 'Legs' },
  { id: 'quads', name: 'Quads', pick: 'Legs' },
  { id: 'hamstrings', name: 'Hamstrings', pick: 'Legs' },
  { id: 'calves', name: 'Calves & shins', pick: 'Arms, Neck & Calves' },
  { id: 'neck', name: 'Neck', pick: 'Torso & Neck' }
];
const EX_MUSCLES = {
  // gym
  legpress: { quads: 1, glutes: 1, hamstrings: .5 },
  dbrdl: { hamstrings: 1, glutes: 1, lowerback: .5, forearms: .5 },
  stepup: { quads: 1, glutes: 1, hamstrings: .5 },
  backext: { lowerback: 1, glutes: .5, hamstrings: .5 },
  trxcurl: { hamstrings: 1, glutes: .5 },
  gobletsq: { quads: 1, glutes: 1, abs: .5 },
  calfstand: { calves: 1 },
  farmer: { forearms: 1, upperback: 1, obliques: .5, abs: .5 },
  birddog: { lowerback: 1, abs: .5, glutes: .5 },
  curlup: { abs: 1 },
  sideplank: { obliques: 1, abs: .5 },
  deadhang: { forearms: 1, lats: .5 },
  latpull: { lats: 1, biceps: .5, upperback: .5 },
  seatedrow: { upperback: 1, lats: 1, biceps: .5 },
  pullup: { lats: 1, biceps: 1, upperback: .5, forearms: .5 },
  inclinedb: { chest: 1, shoulders: .5, triceps: .5 },
  dbpress: { shoulders: 1, triceps: .5 },
  facepull: { upperback: 1, shoulders: .5 },
  crossover: { chest: 1 },
  lateral: { shoulders: 1 },
  neck: { neck: 1 },
  inclinecurl: { biceps: 1 },
  ohtri: { triceps: 1 },
  captain: { abs: 1 },
  bbcurl: { biceps: 1, forearms: .5 },
  pushdown: { triceps: 1 },
  tib: { calves: 1 },
  // kettlebell
  kbswing: { glutes: 1, hamstrings: 1, lowerback: .5, forearms: .5, shoulders: .5 },
  kbpress: { shoulders: 1, triceps: .5, obliques: .5 },
  kbrow: { upperback: 1, lats: 1, biceps: .5, abs: .5, obliques: .5 },
  kbwindmill: { obliques: 1, shoulders: .5, hamstrings: .5, glutes: .5 },
  // home / bodyweight
  bwsquat: { quads: 1, glutes: 1 },
  pushup: { chest: 1, triceps: .5, shoulders: .5 },
  revlunge: { quads: 1, glutes: 1, hamstrings: .5 },
  bridge: { glutes: 1, hamstrings: .5 },
  plank: { abs: 1, obliques: .5 },
  situp: { abs: 1 },
  superman: { lowerback: 1, upperback: .5, glutes: .5 },
  widepush: { chest: 1, shoulders: .5, triceps: .5 },
  calfbw: { calves: 1 },
  wallsit: { quads: 1 },
  diamond: { triceps: 1, chest: .5 },
  chairdip: { triceps: 1, chest: .5, shoulders: .5 }
};
const MUSCLE_WEEKLY_TARGET = 6; // weighted sets per muscle per week that count as "on target"

/* Muscle load from a Show Up history object over the last `days` days ending `endDay` (YYYY-MM-DD).
   Returns { byMuscle: { id: { sets, last, level } }, cardioMin, sessions }. level 0–4 for the heatmap. */
function muscleLoad(history, days, endDay) {
  const d2n = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 864e5;
  const end = d2n(endDay), start = end - days + 1, out = {};
  MUSCLE_GROUPS.forEach(g => { out[g.id] = { sets: 0, last: null }; });
  let cardioMin = 0, sessions = 0;
  Object.keys(history || {}).sort().forEach(day => {
    const h = history[day]; if (!h || !h.done) return;
    const n = d2n(day); if (n > end) return;
    const inWin = n >= start; if (inWin) sessions++;
    ((h.log && h.log.entries) || []).forEach(e => {
      if (e.sets && e.sets.length && e.ex && EX_MUSCLES[e.ex]) {
        Object.entries(EX_MUSCLES[e.ex]).forEach(([m, w]) => {
          if (!out[m]) return;
          if (inWin) out[m].sets += e.sets.length * w;
          if (w >= 1 && (!out[m].last || day > out[m].last)) out[m].last = day;
        });
      } else if (inWin && e.min && !/warm|mobility|finisher/i.test(e.name || '')) cardioMin += +e.min || 0;
    });
  });
  const target = MUSCLE_WEEKLY_TARGET * days / 7;
  Object.values(out).forEach(o => {
    const r = o.sets / target;
    o.level = o.sets <= 0 ? 0 : r < .34 ? 1 : r < .67 ? 2 : r < 1 ? 3 : 4;
    o.daysAgo = o.last ? end - d2n(o.last) : null;
  });
  return { byMuscle: out, cardioMin, sessions, target };
}
/* Muscles that most need work: not hit at all first (longest ago first), then fewest sets. */
function neglectedMuscles(load, n) {
  return MUSCLE_GROUPS.map(g => Object.assign({ id: g.id, name: g.name, pick: g.pick }, load.byMuscle[g.id]))
    .sort((a, b) => (a.level - b.level) || ((b.daysAgo == null ? 999 : b.daysAgo) - (a.daysAgo == null ? 999 : a.daysAgo)) || (a.sets - b.sets))
    .slice(0, n);
}
