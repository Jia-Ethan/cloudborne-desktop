export type DaySlot = 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';

export interface DailyGreeting {
  headline: string;
  subtitle: string;
  slot: DaySlot;
  dateKey: string;
}

const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'] as const;
const WEEKDAY_EN = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export function daySlotOf(hour: number): DaySlot {
  if (hour >= 5 && hour < 9) return 'dawn';
  if (hour >= 9 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 14) return 'noon';
  if (hour >= 14 && hour < 18) return 'afternoon';
  if (hour >= 18 && hour < 22) return 'evening';
  return 'night';
}

function formatDateKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function fillTemplate(template: string, name: string, weekday: string): string {
  const cleanName = name.trim();
  let text = template.replace('{weekday}', weekday);
  if (cleanName) {
    return text.replace('{name}', cleanName);
  }
  text = text
    .replace(/[，,]\s*\{name\}/g, '')
    .replace(/\{name\}\s*[，,]\s*/g, '')
    .replace(/\s*\{name\}/g, '')
    .trim();
  return text;
}

function buildGreetingPool(
  slot: DaySlot,
  weekdayIdx: number,
  month: number,
  day: number,
  isZh: boolean,
): string[] {
  const zhPools: Record<DaySlot, string[]> = {
    dawn: [
      '早安，{name}',
      '晨光正好，{name}',
      '新的一天，{name}',
      '早起开个好头，{name}',
    ],
    morning: [
      '上午好，{name}',
      '周{weekday}好，{name}',
      '今天从哪儿开始，{name}？',
      '新灵感随时就绪，{name}',
    ],
    noon: [
      '午安，{name}',
      '中午好，{name}',
      '午间好时光，{name}',
      '顺手推进点什么，{name}？',
    ],
    afternoon: [
      '下午好，{name}',
      '又回来了，{name}',
      '周{weekday}下午好，{name}',
      '继续推进吧，{name}',
      '午后好时光，{name}',
    ],
    evening: [
      '晚上好，{name}',
      '灯火渐起，{name}',
      '今晚想做点什么，{name}？',
      '归案继续，{name}',
    ],
    night: [
      '夜深了，{name}',
      '深夜灵感时刻，{name}',
      '还在忙呀，{name}',
      '万籁俱寂，慢慢来，{name}',
    ],
  };

  const enPools: Record<DaySlot, string[]> = {
    dawn: [
      'Good morning, {name}',
      'Early start, {name}',
      'Fresh morning, {name}',
    ],
    morning: [
      'Good morning, {name}',
      'Happy {weekday}, {name}',
      'Back at it, {name}',
      'Ready to build, {name}?',
    ],
    noon: [
      'Good afternoon, {name}',
      'Midday check-in, {name}',
      'Back at it, {name}',
      'What’s next, {name}?',
    ],
    afternoon: [
      'Good afternoon, {name}',
      'Back at it, {name}',
      'Happy {weekday}, {name}',
      'What’s on your mind, {name}?',
    ],
    evening: [
      'Good evening, {name}',
      'Back at it, {name}',
      'Good to see you, {name}',
      'How can I help tonight, {name}?',
    ],
    night: [
      'Working late, {name}?',
      'Quiet hours, {name}',
      'Still at it, {name}?',
      'Night owl mode, {name}',
    ],
  };

  const pool = [...(isZh ? zhPools[slot] : enPools[slot])];

  if (weekdayIdx === 1 && (slot === 'dawn' || slot === 'morning')) {
    pool.unshift(isZh ? '新的一周开始了，{name}' : 'Happy Monday, {name}');
  } else if (weekdayIdx === 5 && (slot === 'afternoon' || slot === 'evening')) {
    pool.unshift(isZh ? '周五愉快，{name}' : 'Happy Friday, {name}');
  } else if ((weekdayIdx === 0 || weekdayIdx === 6) && slot !== 'night') {
    pool.unshift(isZh ? '周末好，{name}' : 'Happy weekend, {name}');
  }

  if (month === 12 && day === 31) {
    pool.unshift(isZh ? '岁末安好，{name}' : 'Happy New Year’s Eve, {name}');
  } else if (month === 1 && day === 1) {
    pool.unshift(isZh ? '新年好，{name}' : 'Happy New Year, {name}');
  }

  return pool;
}

const SUBTITLES_ZH = [
  '今天想从哪一段代码或想法开始？',
  '随时聊聊思路、查资料，或直接动手写代码',
  '把目标交给我，我们一步步落地',
  '无论大小任务，现在就可以开工',
];

const SUBTITLES_EN = [
  'What would you like to build, explore, or untangle today?',
  'Ask anything, explore a codebase, or start building right away',
  'Pick a folder or jump straight into a new task',
  'Ready whenever you are — where shall we begin?',
];

export function getDailyWorkbenchGreeting(opts: {
  name?: string | null;
  lang: string;
  now?: Date;
  projectName?: string | null;
}): DailyGreeting {
  const now = opts.now ?? new Date();
  const isZh = opts.lang.startsWith('zh');
  const dateKey = formatDateKey(now);
  const slot = daySlotOf(now.getHours());
  const weekdayIdx = now.getDay();
  const weekday = isZh ? WEEKDAY_ZH[weekdayIdx] : WEEKDAY_EN[weekdayIdx];
  const month = now.getMonth() + 1;
  const day = now.getDate();

  const pool = buildGreetingPool(slot, weekdayIdx, month, day, isZh);
  const seed = hashString(`${dateKey}:${slot}`);
  const picked = pool[seed % pool.length];
  const headline = fillTemplate(picked, opts.name ?? '', weekday);

  const subPool = isZh ? SUBTITLES_ZH : SUBTITLES_EN;
  const subSeed = hashString(`${dateKey}:sub`);
  const subtitle = opts.projectName
    ? isZh
      ? `已在 ${opts.projectName} 就绪 · 今天想推进什么？`
      : `Ready in ${opts.projectName} — what shall we tackle today?`
    : subPool[subSeed % subPool.length];

  return { headline, subtitle, slot, dateKey };
}
