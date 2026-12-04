/* =========================================================================
 *  Tank Arena — tunables & identity tables
 *  All gameplay numbers live here so balancing never means hunting magic ints.
 * ========================================================================= */

export const WORLD = {
  // 1280x640 = 40x20 blocks of 32px.  The interior (38x18 blocks) divides
  // exactly by PITCH=3 into 13x6 cells — a dense, snooker-friendly maze with
  // 64px corridors (2.6x tank width) instead of long open sightlines.
  width: 1280,
  height: 640,
  block: 32,
  /** fixed simulation step, seconds */
  dt: 1 / 120,
  maxFrameDt: 0.1,
};

/* ---- Tank ------------------------------------------------------------- */
export const TANK = {
  radius: 12,
  speed: 132,          // px / s forward
  reverseSpeed: 88,
  turnRate: 3.45,      // rad / s
  accel: 900,
  friction: 6.5,
  fireCooldown: 0.34,
  maxBullets: 5,       // classic Tank Trouble: five shells in flight
  muzzleOffset: 19,
  recoil: 26,
  invulnAfterSpawn: 1.1,
  /*
   * Touch steering ("point the stick, the tank goes there") needs a faster
   * traverse than keyboard tap-turning, otherwise flicking the stick feels
   * like the tank is ignoring you. Applied only in absolute-heading mode.
   */
  touchTurnBoost: 2.8,
  /** Heading error beyond this reverses instead of doing a slow 180. */
  reverseThreshold: 2.30,
  /** Throttle floor while still swinging onto the new heading. */
  turnCreep: 0.34,
};

/* ---- Shells ----------------------------------------------------------- */
export const SHELL = {
  speed: 540,
  radius: 4.2,
  maxBounces: 4,
  life: 5.5,
  /** below this speed fraction after a bounce we stop the shell */
  minSpeed: 0.35,
};

export const GATLING = {
  speed: 470,
  radius: 3.2,
  interval: 0.075,
  bounces: 2,
  life: 2.2,
  spread: 0.10,
};

export const HOMING = {
  speed: 300,
  turn: 2.9,
  life: 6.5,
  radius: 5,
};

export const RC = {
  speed: 330,
  turn: 3.6,
  life: 7,
  radius: 5.5,
};

export const FRAG = {
  blastR: 62,
  shards: 10,
  shardSpeed: 400,
};

export const MINE = {
  radius: 9,
  armDelay: 0.7,
  triggerR: 30,
  /** claymore behaviour: beeps for `fuse` seconds after being tripped */
  fuse: 0.95,
  blastR: 58,
  /** shrapnel sprayed on detonation — each shard is a lethal shell */
  shards: 12,
  shardSpeed: 430,
  shardLife: 1.25,
  maxPerPlayer: 3,
  life: 26,
};

export const DEATHRAY = {
  duration: 1.15,
  width: 13,
};

export const PICKUP = {
  radius: 15,
  maxOnField: 3,
  interval: 7.5,
  firstSpawn: 3.2,
  hoverAmp: 5,
};

/* ---- Match ------------------------------------------------------------ */
export const MATCH = {
  targetScore: 5,
  countdown: 3,
  roundOverDelay: 2.4,
  respawnGrace: 0.4,
};

/* ---- Themes ----------------------------------------------------------- */
export const THEMES = [
  {
    id: 'amber',
    name: '废弃工厂',
    floor: '#12141b',
    floorAlt: '#171a23',
    wall: '#39435a',
    wallTop: '#5d6d8f',
    wallEdge: '#7d92bb',
    accent: '#ffb545',
    glow: 'rgba(255,181,69,0.35)',
    fog: 'rgba(255,181,69,0.05)',
  },
  {
    id: 'cyan',
    name: '冷却水塔',
    floor: '#0f161d',
    floorAlt: '#132029',
    wall: '#2f4757',
    wallTop: '#4e7288',
    wallEdge: '#6fa3bf',
    accent: '#4fd8ff',
    glow: 'rgba(79,216,255,0.35)',
    fog: 'rgba(79,216,255,0.05)',
  },
  {
    id: 'magenta',
    name: '霓虹仓库',
    floor: '#16111c',
    floorAlt: '#1d1526',
    wall: '#463456',
    wallTop: '#6c5083',
    wallEdge: '#9571b4',
    accent: '#ff6ad5',
    glow: 'rgba(255,106,213,0.32)',
    fog: 'rgba(255,106,213,0.05)',
  },
  {
    id: 'lime',
    name: '生化实验区',
    floor: '#101711',
    floorAlt: '#152017',
    wall: '#334a37',
    wallTop: '#4f7357',
    wallEdge: '#77a683',
    accent: '#8dff6a',
    glow: 'rgba(141,255,106,0.30)',
    fog: 'rgba(141,255,106,0.05)',
  },
  {
    id: 'coral',
    name: '熔炉车间',
    floor: '#191113',
    floorAlt: '#221519',
    wall: '#553238',
    wallTop: '#7d4b52',
    wallEdge: '#a86d75',
    accent: '#ff7a5c',
    glow: 'rgba(255,122,92,0.32)',
    fog: 'rgba(255,122,92,0.05)',
  },
];

/* ---- Player identity -------------------------------------------------- */
export const PLAYER_COLORS = [
  { body: '#ff5470', deep: '#b3223c', light: '#ffa8b6', name: '红' },
  { body: '#3fa9ff', deep: '#1258a8', light: '#a6d8ff', name: '蓝' },
  { body: '#5ce07a', deep: '#1f8b3d', light: '#b6f5c4', name: '绿' },
  { body: '#ffc93c', deep: '#b3800c', light: '#ffe6a3', name: '黄' },
];

export const PLAYER_NAMES = ['玩家 1', '玩家 2', '玩家 3', '玩家 4'];

/* ---- Weapons ---------------------------------------------------------- */
export const WEAPONS = {
  cannon: {
    id: 'cannon',
    name: '标准炮',
    short: '炮',
    ammo: Infinity,
    color: '#ffe9b8',
    icon: 'cannon',
    hint: '反弹炮弹，一发致命',
  },
  laser: {
    id: 'laser',
    name: '激光瞄准',
    short: '瞄',
    ammo: 6,
    color: '#ff5c7a',
    icon: 'laser',
    hint: '显示反射弹道，炮弹变为高速光束',
  },
  deathray: {
    id: 'deathray',
    name: '死亡射线',
    short: '死',
    ammo: 1,
    color: '#c86bff',
    icon: 'deathray',
    hint: '贯穿全场的毁灭射线，无视墙体',
  },
  gatling: {
    id: 'gatling',
    name: '加特林',
    short: '加',
    ammo: 26,
    color: '#ffd166',
    icon: 'gatling',
    hint: '按住猛烈扫射，弹雨会四处反弹',
  },
  frag: {
    id: 'frag',
    name: '破片弹',
    short: '破',
    ammo: 2,
    color: '#ff9f43',
    icon: 'frag',
    hint: '爆炸后向四周喷射碎片',
  },
  homing: {
    id: 'homing',
    name: '追踪导弹',
    short: '追',
    ammo: 2,
    color: '#66e2c4',
    icon: 'homing',
    hint: '自动锁定最近的敌方坦克',
  },
  rc: {
    id: 'rc',
    name: '遥控导弹',
    short: '遥',
    ammo: 1,
    color: '#8ea2ff',
    icon: 'rc',
    hint: '亲自驾驶导弹，坦克原地待命',
  },
  mine: {
    id: 'mine',
    name: '隐形地雷',
    short: '雷',
    ammo: 3,
    color: '#9aa5b8',
    icon: 'mine',
    hint: '在身后布雷，触碰即爆',
  },
  shotgun: {
    id: 'shotgun',
    name: '散射炮',
    short: '散',
    ammo: 4,
    color: '#ff8fa3',
    icon: 'shotgun',
    hint: '一次三发扇形弹幕',
  },
  shield: {
    id: 'shield',
    name: '能量护盾',
    short: '盾',
    ammo: 1,
    color: '#7ce8ff',
    icon: 'shield',
    hint: '抵挡一次致命伤害',
  },
};

export const DROP_TABLE = [
  'laser', 'deathray', 'gatling', 'frag', 'homing', 'rc', 'mine', 'shotgun', 'shield',
];

export const DIFFICULTY = {
  /*
   * The four tiers differ in real capability, not in hidden stat cheats.
   * The big levers, roughly in order of how much they matter:
   *   bankSkill  – how often the bot even looks for a ricochet solution.
   *                A rookie basically only shoots what it can see.
   *   reaction   – how long a target must sit in the crosshair first.
   *   aimError   – radians of deliberate aim noise.
   *   turretRate – how fast the turret can traverse (rookies are sluggish).
   *   dodge      – weight of the bullet-evasion steering.
   */
  easy: {
    id: 'easy',
    name: '新兵',
    reaction: 0.62,
    aimError: 0.30,
    samples: 20,
    dodge: 0.10,
    predict: 0.0,
    aggression: 0.30,
    leadShot: 0.0,
    thinkInterval: 0.38,
    bankSkill: 0.05,
    turretRate: 1.5,
    moveSpeed: 0.74,
    fireHesitation: 0.55,
    maxBounces: 1,
  },
  normal: {
    id: 'normal',
    name: '老兵',
    reaction: 0.30,
    aimError: 0.105,
    samples: 48,
    dodge: 0.42,
    predict: 0.55,
    aggression: 0.58,
    leadShot: 0.5,
    thinkInterval: 0.20,
    bankSkill: 0.35,
    turretRate: 2.6,
    moveSpeed: 0.88,
    fireHesitation: 0.22,
    maxBounces: 2,
  },
  hard: {
    id: 'hard',
    name: '精锐',
    reaction: 0.15,
    aimError: 0.040,
    samples: 96,
    dodge: 0.78,
    predict: 1.0,
    aggression: 0.84,
    leadShot: 0.9,
    thinkInterval: 0.11,
    bankSkill: 0.75,
    turretRate: 4.0,
    moveSpeed: 1.0,
    fireHesitation: 0.06,
    maxBounces: 3,
  },
  insane: {
    id: 'insane',
    name: '疯狂',
    reaction: 0.05,
    aimError: 0.010,
    samples: 144,
    dodge: 0.96,
    predict: 1.45,
    aggression: 0.97,
    leadShot: 1,
    thinkInterval: 0.06,
    bankSkill: 1.0,
    turretRate: 5.5,
    moveSpeed: 1.0,
    fireHesitation: 0,
    maxBounces: 4,
  },
};
